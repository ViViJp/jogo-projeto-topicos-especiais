import hashlib
import json
import mimetypes
import subprocess
from pathlib import Path

import pulumi
import pulumi_aws as aws
from cors_origins import cors_origins
from turn_infra import managed_turn

stack = pulumi.get_stack()
if stack not in ("dev", "prod"):
    raise Exception("A stack precisa se chamar dev ou prod.")

config = pulumi.Config()
publish_domain = config.get_bool("publishDomain") or False

prefix = f"flesh-to-chrome-{stack}"
root = Path(__file__).parent
services_dir = root / "services"
domain = "flesh-to-chrome.negoci.online"
# Bucket do S3 e prefixo de domínio do Cognito são nomes globais (de toda a AWS, o segundo por região).
# Sem sufixo, o `pulumi up` de outra conta bate num nome já usado. O ID da conta é fixo e público o
# bastante para isso, então o preview não muda a cada execução. `nameSuffix` troca o valor se preciso.
global_suffix = (config.get("nameSuffix") or aws.get_caller_identity().account_id).lower()
frontend_bucket_name = f"{prefix}-frontend-{global_suffix}"
cognito_domain_prefix = f"ftc-{stack}-negoci-{global_suffix}"
is_prod = stack == "prod"

zone = None
if is_prod:
    # Se a zona pública do domínio já existe e está delegada, hostedZoneId a adota em vez de criar outra.
    # O ID não é segredo. Depois do primeiro apply a stack já tem a zona no estado.
    existing_zone_id = config.get("hostedZoneId")
    zone = aws.route53.Zone(
        "flesh-to-chrome-zone",
        name=domain,
        # Preserva a identidade do recurso no estado durante a troca de nome lógico.
        opts=pulumi.ResourceOptions(
            aliases=[pulumi.Alias(name="nihil-legere-possum")],
            import_=existing_zone_id or None,
            # A zona é delegada no DNS pai. Apagá-la quebra o domínio.
            protect=True,
        ),
    )
    pulumi.export("nameservers", zone.name_servers)
    pulumi.export("domain", domain)


def table(name, with_ttl=False, with_stream=False):
    kwargs = {}
    if with_ttl:
        kwargs["ttl"] = aws.dynamodb.TableTtlArgs(attribute_name="ttl", enabled=True)
    if with_stream:
        kwargs["stream_enabled"] = True
        kwargs["stream_view_type"] = "NEW_IMAGE"
    return aws.dynamodb.Table(
        name,
        name=f"{prefix}-{name}",
        attributes=[
            aws.dynamodb.TableAttributeArgs(name="pk", type="S"),
            aws.dynamodb.TableAttributeArgs(name="sk", type="S"),
        ],
        hash_key="pk",
        range_key="sk",
        billing_mode="PAY_PER_REQUEST",
        **kwargs,
    )


def publish(service, table_resource, variables=None, invoke_function=None, ses_identity=None, consume_queues=None):
    path = services_dir / service
    subprocess.run(["npm", "install", "--omit=dev"], cwd=path, check=True)

    role = aws.iam.Role(
        f"{service}-role",
        assume_role_policy=json.dumps(
            {
                "Version": "2012-10-17",
                "Statement": [
                    {
                        "Effect": "Allow",
                        "Principal": {"Service": "lambda.amazonaws.com"},
                        "Action": "sts:AssumeRole",
                    }
                ],
            }
        ),
    )
    aws.iam.RolePolicyAttachment(
        f"{service}-logs",
        role=role.name,
        policy_arn="arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
    )
    aws.iam.RolePolicy(
        f"{service}-dynamodb",
        role=role.id,
        policy=table_resource.arn.apply(
            lambda arn: json.dumps(
                {
                    "Version": "2012-10-17",
                    "Statement": [
                        {
                            "Effect": "Allow",
                            "Action": [
                                "dynamodb:GetItem",
                                "dynamodb:PutItem",
                                "dynamodb:UpdateItem",
                                "dynamodb:DeleteItem",
                                "dynamodb:Query",
                                "dynamodb:TransactWriteItems",
                                "dynamodb:ConditionCheckItem",
                            ],
                            "Resource": [arn, f"{arn}/index/*"],
                        }
                    ],
                }
            )
        ),
    )
    if service == "comunicacoes":
        caller = aws.get_caller_identity()
        region = pulumi.Config("aws").get("region") or "sa-east-1"
        identity = ses_identity or domain
        aws.iam.RolePolicy(
            f"{service}-ses",
            role=role.id,
            policy=json.dumps(
                {
                    "Version": "2012-10-17",
                    "Statement": [
                        {
                            "Effect": "Allow",
                            "Action": ["ses:SendEmail", "ses:SendRawEmail"],
                            "Resource": f"arn:aws:ses:{region}:{caller.account_id}:identity/{identity}",
                        }
                    ],
                }
            ),
        )
    if invoke_function is not None:
        aws.iam.RolePolicy(
            f"{service}-invoke-service",
            role=role.id,
            policy=invoke_function.arn.apply(
                lambda arn: json.dumps(
                    {
                        "Version": "2012-10-17",
                        "Statement": [
                            {
                                "Effect": "Allow",
                                "Action": "lambda:InvokeFunction",
                                "Resource": arn,
                            }
                        ],
                    }
                )
            ),
        )
    consume_policy = None
    if consume_queues:
        consume_policy = aws.iam.RolePolicy(
            f"{service}-consume-events",
            role=role.id,
            policy=pulumi.Output.all(*[queue.arn for queue in consume_queues]).apply(
                lambda arns: json.dumps(
                    {
                        "Version": "2012-10-17",
                        "Statement": [
                            {
                                "Effect": "Allow",
                                "Action": [
                                    "sqs:ReceiveMessage",
                                    "sqs:DeleteMessage",
                                    "sqs:GetQueueAttributes",
                                ],
                                "Resource": arns,
                            }
                        ],
                    }
                )
            ),
        )
    environment = {"TABLE_NAME": table_resource.name, **(variables or {})}
    fn = aws.lambda_.Function(
        service,
        name=f"{prefix}-{service}",
        runtime=aws.lambda_.Runtime.NODE_JS22D_X,
        handler="index.handler",
        role=role.arn,
        code=pulumi.FileArchive(str(path)),
        timeout=10,
        environment=aws.lambda_.FunctionEnvironmentArgs(variables=environment),
        opts=pulumi.ResourceOptions(depends_on=[consume_policy]) if consume_policy else None,
    )
    pulumi.export(f"{service}_function", fn.name)
    pulumi.export(f"{service}_table", table_resource.name)
    return fn


def event_pipeline(
    producer_tables,
    audit_queue,
    communications_queue,
    publish_failure_queue,
    audit_function,
    communications_function,
):
    path = services_dir / "event-publisher"
    subprocess.run(["npm", "install", "--omit=dev"], cwd=path, check=True)
    role = aws.iam.Role(
        "event-publisher-role",
        assume_role_policy=json.dumps(
            {
                "Version": "2012-10-17",
                "Statement": [{
                    "Effect": "Allow",
                    "Principal": {"Service": "lambda.amazonaws.com"},
                    "Action": "sts:AssumeRole",
                }],
            }
        ),
    )
    aws.iam.RolePolicyAttachment(
        "event-publisher-logs",
        role=role.name,
        policy_arn="arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
    )
    stream_policy = aws.iam.RolePolicy(
        "event-publisher-streams",
        role=role.id,
        policy=pulumi.Output.all(*[table_resource.stream_arn for table_resource in producer_tables]).apply(
            lambda arns: json.dumps(
                {
                    "Version": "2012-10-17",
                    "Statement": [{
                        "Effect": "Allow",
                        "Action": [
                            "dynamodb:DescribeStream",
                            "dynamodb:GetRecords",
                            "dynamodb:GetShardIterator",
                            "dynamodb:ListStreams",
                        ],
                        "Resource": arns,
                    }],
                }
            )
        ),
    )
    queue_policy = aws.iam.RolePolicy(
        "event-publisher-queues",
        role=role.id,
        policy=pulumi.Output.all(audit_queue.arn, communications_queue.arn, publish_failure_queue.arn).apply(
            lambda arns: json.dumps(
                {
                    "Version": "2012-10-17",
                    "Statement": [{
                        "Effect": "Allow",
                        "Action": "sqs:SendMessage",
                        "Resource": arns,
                    }],
                }
            )
        ),
    )
    publisher = aws.lambda_.Function(
        "event-publisher",
        name=f"{prefix}-event-publisher",
        runtime=aws.lambda_.Runtime.NODE_JS22D_X,
        handler="index.handler",
        role=role.arn,
        code=pulumi.FileArchive(str(path)),
        timeout=15,
        environment=aws.lambda_.FunctionEnvironmentArgs(
            variables={
                "AUDIT_QUEUE_URL": audit_queue.url,
                "COMMUNICATIONS_QUEUE_URL": communications_queue.url,
            }
        ),
        opts=pulumi.ResourceOptions(depends_on=[stream_policy, queue_policy]),
    )
    for index, table_resource in enumerate(producer_tables):
        aws.lambda_.EventSourceMapping(
            f"outbox-stream-{index}",
            event_source_arn=table_resource.stream_arn,
            function_name=publisher.arn,
            starting_position="LATEST",
            batch_size=10,
            bisect_batch_on_function_error=True,
            maximum_retry_attempts=5,
            destination_config={
                "on_failure": {
                    "destination_arn": publish_failure_queue.arn,
                }
            },
        )
    aws.lambda_.EventSourceMapping(
        "audit-events-consumer",
        event_source_arn=audit_queue.arn,
        function_name=audit_function.arn,
        batch_size=10,
        function_response_types=["ReportBatchItemFailures"],
    )
    aws.lambda_.EventSourceMapping(
        "communication-events-consumer",
        event_source_arn=communications_queue.arn,
        function_name=communications_function.arn,
        batch_size=10,
        function_response_types=["ReportBatchItemFailures"],
    )
    return publisher


ROUTES = {
    "conta": [
        "GET /auth/google/start",
        "GET /auth/google/callback",
        "POST /auth/session",
        "GET /me",
        "POST /auth/logout",
    ],
    "campanha": [
        "GET /me/campaign",
        "PUT /me/campaign",
        "POST /me/campaign/reset",
        "POST /me/campaign/restore-gate",
    ],
    "partidas": [
        "POST /matches",
        "POST /matches/join",
        "GET /me/matches",
        "GET /matches/{id}",
        "POST /matches/{id}/heartbeat",
        "POST /matches/{id}/ready",
        "POST /matches/{id}/finish",
        "POST /matches/{id}/recover",
        "POST /matches/{id}/leave",
        "POST /matches/{id}/connection-ticket",
        "POST /matches/{id}/ice-servers",
    ],
    "comunicacoes": [
        "GET /me/notifications",
        "PATCH /me/notifications/{id}",
        "GET /me/notification-preferences",
        "PATCH /me/notification-preferences",
    ],
    "auditoria": [
        "GET /me/audit-events",
    ],
}


def http_api(api, functions, authorizer):
    routes = []
    for service, route_keys in ROUTES.items():
        fn = functions[service]
        integration = aws.apigatewayv2.Integration(
            f"{service}-integration",
            api_id=api.id,
            integration_type="AWS_PROXY",
            integration_method="POST",
            integration_uri=fn.invoke_arn,
            payload_format_version="2.0",
        )
        aws.lambda_.Permission(
            f"{service}-invoke",
            action="lambda:InvokeFunction",
            function=fn.name,
            principal="apigateway.amazonaws.com",
            source_arn=api.execution_arn.apply(lambda arn: f"{arn}/*/*"),
        )
        for route_key in route_keys:
            slug = route_key.lower().replace(" ", "-").replace("/", "-").replace("{", "").replace("}", "")
            public = route_key in (
                "GET /auth/google/start",
                "GET /auth/google/callback",
                "POST /auth/session",
                "POST /auth/logout",
            )
            routes.append(
                aws.apigatewayv2.Route(
                    f"route-{slug}",
                    api_id=api.id,
                    route_key=route_key,
                    authorization_type="NONE" if public else "JWT",
                    authorizer_id=None if public else authorizer.id,
                    authorization_scopes=None if public else ["openid"],
                    target=integration.id.apply(lambda integration_id: f"integrations/{integration_id}"),
                )
            )
    stage = aws.apigatewayv2.Stage(
        "default",
        api_id=api.id,
        name="$default",
        auto_deploy=True,
        opts=pulumi.ResourceOptions(depends_on=routes),
    )
    pulumi.export("http_api", api.api_endpoint)
    return api, stage


def frontend_cdn(certificate_arn=None, aliases=None):
    bucket = aws.s3.Bucket(
        "frontend",
        bucket=frontend_bucket_name,
        force_destroy=not is_prod,
    )
    aws.s3.BucketPublicAccessBlock(
        "frontend-block",
        bucket=bucket.id,
        block_public_acls=True,
        block_public_policy=True,
        ignore_public_acls=True,
        restrict_public_buckets=True,
    )
    upload_frontend(bucket)
    oac = aws.cloudfront.OriginAccessControl(
        "frontend-oac",
        name=f"{prefix}-frontend",
        origin_access_control_origin_type="s3",
        signing_behavior="always",
        signing_protocol="sigv4",
    )
    if certificate_arn is None:
        viewer = aws.cloudfront.DistributionViewerCertificateArgs(
            cloudfront_default_certificate=True,
        )
        alias_args = {}
    else:
        viewer = aws.cloudfront.DistributionViewerCertificateArgs(
            acm_certificate_arn=certificate_arn,
            ssl_support_method="sni-only",
            minimum_protocol_version="TLSv1.2_2021",
        )
        alias_args = {"aliases": aliases}
    cache = aws.cloudfront.get_cache_policy(name="Managed-CachingOptimized")
    fresh = aws.cloudfront.get_cache_policy(name="Managed-CachingDisabled")
    distribution = aws.cloudfront.Distribution(
        "frontend",
        enabled=True,
        is_ipv6_enabled=True,
        comment=f"{prefix} frontend",
        origins=[
            aws.cloudfront.DistributionOriginArgs(
                origin_id="s3",
                domain_name=bucket.bucket_regional_domain_name,
                origin_access_control_id=oac.id,
            )
        ],
        default_root_object="index.html",
        default_cache_behavior=aws.cloudfront.DistributionDefaultCacheBehaviorArgs(
            target_origin_id="s3",
            viewer_protocol_policy="redirect-to-https",
            allowed_methods=["GET", "HEAD", "OPTIONS"],
            cached_methods=["GET", "HEAD"],
            compress=True,
            cache_policy_id=cache.id,
        ),
        ordered_cache_behaviors=[
            aws.cloudfront.DistributionOrderedCacheBehaviorArgs(
                path_pattern="index.html",
                target_origin_id="s3",
                viewer_protocol_policy="redirect-to-https",
                allowed_methods=["GET", "HEAD", "OPTIONS"],
                cached_methods=["GET", "HEAD"],
                compress=True,
                cache_policy_id=fresh.id,
            ),
            aws.cloudfront.DistributionOrderedCacheBehaviorArgs(
                path_pattern="cloud-config.json",
                target_origin_id="s3",
                viewer_protocol_policy="redirect-to-https",
                allowed_methods=["GET", "HEAD", "OPTIONS"],
                cached_methods=["GET", "HEAD"],
                compress=True,
                cache_policy_id=fresh.id,
            ),
        ],
        restrictions=aws.cloudfront.DistributionRestrictionsArgs(
            geo_restriction=aws.cloudfront.DistributionRestrictionsGeoRestrictionArgs(
                restriction_type="none",
            )
        ),
        viewer_certificate=viewer,
        **alias_args,
    )
    aws.s3.BucketPolicy(
        "frontend-policy",
        bucket=bucket.id,
        policy=pulumi.Output.all(bucket.arn, distribution.arn).apply(
            lambda args: json.dumps(
                {
                    "Version": "2012-10-17",
                    "Statement": [
                        {
                            "Effect": "Allow",
                            "Principal": {"Service": "cloudfront.amazonaws.com"},
                            "Action": "s3:GetObject",
                            "Resource": f"{args[0]}/*",
                            "Condition": {"StringEquals": {"AWS:SourceArn": args[1]}},
                        }
                    ],
                }
            )
        ),
    )
    pulumi.export("frontend", distribution.domain_name)
    return bucket, distribution


def certificate(name, domain_name, alternative_names, provider=None):
    opts = pulumi.ResourceOptions(provider=provider) if provider else None
    cert = aws.acm.Certificate(
        name,
        domain_name=domain_name,
        subject_alternative_names=alternative_names or None,
        validation_method="DNS",
        opts=opts,
    )
    records = []
    count = 1 + len(alternative_names or [])
    for index in range(count):
        option = cert.domain_validation_options[index]
        records.append(
            aws.route53.Record(
                f"{name}-validation-{index}",
                zone_id=zone.zone_id,
                name=option.resource_record_name,
                type=option.resource_record_type,
                records=[option.resource_record_value],
                ttl=300,
                allow_overwrite=True,
            )
        )
    validation = aws.acm.CertificateValidation(
        f"{name}-ready",
        certificate_arn=cert.arn,
        validation_record_fqdns=[record.fqdn for record in records],
        opts=opts,
    )
    return validation


def prod_names(api, stage, signaling_endpoint):
    use1 = aws.Provider("us-east-1", region="us-east-1")
    frontend_cert = certificate(
        "frontend-cert",
        domain,
        [f"www.{domain}"],
        provider=use1,
    )
    named_bucket, named = frontend_cdn(
        certificate_arn=frontend_cert.certificate_arn,
        aliases=[domain, f"www.{domain}"],
    )
    aws.s3.BucketObjectv2(
        "frontend-cloud-config",
        bucket=named_bucket.id,
        key="cloud-config.json",
        content=pulumi.Output.all(api.api_endpoint, signaling_endpoint).apply(
            lambda endpoints: json.dumps({
                "api": endpoints[0],
                "signaling": endpoints[1] or "",
                "iceServers": [{"urls": "stun:stun.l.google.com:19302"}],
            })
        ),
        content_type="application/json; charset=utf-8",
        cache_control="no-cache",
    )
    for hostname in (domain, f"www.{domain}"):
        slug = "apex" if hostname == domain else "www"
        for record_type in ("A", "AAAA"):
            aws.route53.Record(
                f"{slug}-{record_type.lower()}",
                zone_id=zone.zone_id,
                name=hostname,
                type=record_type,
                aliases=[
                    aws.route53.RecordAliasArgs(
                        name=named.domain_name,
                        zone_id=named.hosted_zone_id,
                        evaluate_target_health=False,
                    )
                ],
            )

    api_cert = certificate("api-cert", f"api.{domain}", [])
    api_domain = aws.apigatewayv2.DomainName(
        "api-domain",
        domain_name=f"api.{domain}",
        domain_name_configuration=aws.apigatewayv2.DomainNameDomainNameConfigurationArgs(
            certificate_arn=api_cert.certificate_arn,
            endpoint_type="REGIONAL",
            security_policy="TLS_1_2",
        ),
    )
    aws.apigatewayv2.ApiMapping(
        "api-mapping",
        api_id=api.id,
        domain_name=api_domain.domain_name,
        stage=stage.name,
        opts=pulumi.ResourceOptions(depends_on=[stage]),
    )
    aws.route53.Record(
        "api-a",
        zone_id=zone.zone_id,
        name=f"api.{domain}",
        type="A",
        aliases=[
            aws.route53.RecordAliasArgs(
                name=api_domain.domain_name_configuration.target_domain_name,
                zone_id=api_domain.domain_name_configuration.hosted_zone_id,
                evaluate_target_health=False,
            )
        ],
    )
    pulumi.export("api_hostname", f"api.{domain}")


def upload_frontend(bucket):
    game = root.parent / "flesh-to-chrome"
    subprocess.run(["npm", "install"], cwd=game, check=True)
    subprocess.run(["npm", "run", "build"], cwd=game, check=True)
    dist = game / "dist"
    files = [path for path in dist.rglob("*") if path.is_file()]
    if not files:
        raise Exception("O build do frontend não gerou arquivos.")
    for path in files:
        key = path.relative_to(dist).as_posix()
        guessed = mimetypes.guess_type(path.name)[0] or "application/octet-stream"
        if guessed.startswith("text/") or guessed in ("application/javascript", "application/json"):
            guessed = f"{guessed}; charset=utf-8"
        aws.s3.BucketObjectv2(
            "frontend-index" if key == "index.html" else f"frontend-{hashlib.sha1(key.encode()).hexdigest()[:12]}",
            bucket=bucket.id,
            key=key,
            source=pulumi.FileAsset(str(path)),
            content_type=guessed,
            cache_control="no-cache" if key == "index.html" else "public, max-age=86400",
        )


def players(api):
    region = pulumi.Config("aws").get("region") or "sa-east-1"
    google_id = config.get("googleClientId")
    google_secret = config.get_secret("googleClientSecret")
    google_enabled = bool(google_id) and google_secret is not None
    pool = aws.cognito.UserPool(
        "players",
        name=f"{prefix}-players",
        username_attributes=["email"],
        auto_verified_attributes=["email"],
        admin_create_user_config=aws.cognito.UserPoolAdminCreateUserConfigArgs(
            allow_admin_create_user_only=True,
        ),
    )
    # O Cognito aceita um domínio por pool. Na troca do nome, o domínio antigo sai antes de o novo entrar.
    aws.cognito.UserPoolDomain(
        "players-domain",
        domain=cognito_domain_prefix,
        user_pool_id=pool.id,
        opts=pulumi.ResourceOptions(delete_before_replace=True),
    )
    google = None
    if google_enabled:
        google = aws.cognito.IdentityProvider(
            "google",
            user_pool_id=pool.id,
            provider_name="Google",
            provider_type="Google",
            provider_details=pulumi.Output.all(google_id, google_secret).apply(
                lambda values: {
                    "client_id": values[0],
                    "client_secret": values[1],
                    "authorize_scopes": "openid email profile",
                }
            ),
            attribute_mapping={"email": "email", "name": "name", "username": "sub"},
        )
    oauth = {}
    if google_enabled:
        callbacks = [pulumi.Output.concat(api.api_endpoint, "/auth/google/callback")]
        if is_prod and publish_domain:
            callbacks.append(f"https://api.{domain}/auth/google/callback")
        oauth = {
            "allowed_oauth_flows_user_pool_client": True,
            "allowed_oauth_flows": ["code"],
            "allowed_oauth_scopes": ["openid", "email", "profile"],
            "supported_identity_providers": ["Google"],
            "callback_urls": callbacks,
        }
    client = aws.cognito.UserPoolClient(
        "players-client",
        name=f"{prefix}-web",
        user_pool_id=pool.id,
        generate_secret=True,
        explicit_auth_flows=["ALLOW_REFRESH_TOKEN_AUTH"],
        prevent_user_existence_errors="ENABLED",
        enable_token_revocation=True,
        opts=pulumi.ResourceOptions(depends_on=[google]) if google else None,
        **oauth,
    )
    authorizer = aws.apigatewayv2.Authorizer(
        "jwt",
        api_id=api.id,
        authorizer_type="JWT",
        name=f"{prefix}-jwt",
        identity_sources=["$request.header.Authorization"],
        jwt_configuration=aws.apigatewayv2.AuthorizerJwtConfigurationArgs(
            issuer=pool.id.apply(lambda pool_id: f"https://cognito-idp.{region}.amazonaws.com/{pool_id}"),
            audiences=[client.id],
        ),
    )
    pulumi.export("login_domain", f"{cognito_domain_prefix}.auth.{region}.amazoncognito.com")
    return pool, client, authorizer, google_enabled


def prod_mail():
    identity = aws.ses.DomainIdentity("ses-domain", domain=domain)
    dkim = aws.ses.DomainDkim("ses-dkim", domain=identity.domain)
    aws.route53.Record(
        "ses-verification",
        zone_id=zone.zone_id,
        name=f"_amazonses.{domain}",
        type="TXT",
        ttl=600,
        # O provider da AWS já coloca as aspas do TXT; com aspas aqui o Route 53 recusa (""valor"").
        records=[identity.verification_token],
    )
    for index in range(3):
        token = dkim.dkim_tokens.apply(lambda values, index=index: values[index])
        aws.route53.Record(
            f"ses-dkim-{index}",
            zone_id=zone.zone_id,
            name=token.apply(lambda value: f"{value}._domainkey.{domain}"),
            type="CNAME",
            ttl=600,
            records=[token.apply(lambda value: f"{value}.dkim.amazonses.com")],
        )


def open_api(temporary_origin=None):
    origins = cors_origins(domain, None) if temporary_origin is None else temporary_origin.apply(
        lambda origin: cors_origins(domain, origin)
    )
    return aws.apigatewayv2.Api(
        "http",
        name=f"{prefix}-http",
        protocol_type="HTTP",
        cors_configuration=aws.apigatewayv2.ApiCorsConfigurationArgs(
            allow_origins=origins,
            allow_methods=["GET", "POST", "PUT", "PATCH", "OPTIONS"],
            allow_headers=["authorization", "content-type"],
        ),
    )


def websocket_signaling(table_resource, partidas_function):
    path = services_dir / "signaling"
    subprocess.run(["npm", "install", "--omit=dev"], cwd=path, check=True)
    api = aws.apigatewayv2.Api(
        "signaling-websocket",
        name=f"{prefix}-signaling",
        protocol_type="WEBSOCKET",
        route_selection_expression="$request.body.action",
    )
    role = aws.iam.Role(
        "signaling-role",
        assume_role_policy=json.dumps({
            "Version": "2012-10-17",
            "Statement": [{
                "Effect": "Allow",
                "Principal": {"Service": "lambda.amazonaws.com"},
                "Action": "sts:AssumeRole",
            }],
        }),
    )
    logs = aws.iam.RolePolicyAttachment(
        "signaling-logs",
        role=role.name,
        policy_arn="arn:aws:iam::aws:policy/service-role/AWSLambdaBasicExecutionRole",
    )
    access = aws.iam.RolePolicy(
        "signaling-access",
        role=role.id,
        policy=pulumi.Output.all(table_resource.arn, api.execution_arn, partidas_function.arn).apply(
            lambda values: json.dumps({
                "Version": "2012-10-17",
                "Statement": [
                    {
                        "Effect": "Allow",
                        "Action": [
                            "dynamodb:GetItem",
                            "dynamodb:PutItem",
                            "dynamodb:UpdateItem",
                            "dynamodb:DeleteItem",
                            "dynamodb:Query",
                            "dynamodb:TransactWriteItems",
                        ],
                        "Resource": values[0],
                    },
                    {
                        "Effect": "Allow",
                        "Action": "execute-api:ManageConnections",
                        "Resource": f"{values[1]}/*/@connections/*",
                    },
                    {
                        "Effect": "Allow",
                        "Action": "lambda:InvokeFunction",
                        "Resource": values[2],
                    },
                ],
            })
        ),
    )
    function = aws.lambda_.Function(
        "signaling",
        name=f"{prefix}-signaling",
        runtime=aws.lambda_.Runtime.NODE_JS22D_X,
        handler="index.handler",
        role=role.arn,
        code=pulumi.FileArchive(str(path)),
        timeout=10,
        environment=aws.lambda_.FunctionEnvironmentArgs(
            variables={
                "TABLE_NAME": table_resource.name,
                "PARTIDAS_FUNCTION_NAME": partidas_function.name,
            }
        ),
        opts=pulumi.ResourceOptions(depends_on=[logs, access]),
    )
    integration = aws.apigatewayv2.Integration(
        "signaling-integration",
        api_id=api.id,
        integration_type="AWS_PROXY",
        integration_method="POST",
        integration_uri=function.invoke_arn,
    )
    routes = [
        aws.apigatewayv2.Route(
            f"signaling-{route[1:]}",
            api_id=api.id,
            route_key=route,
            target=integration.id.apply(lambda value: f"integrations/{value}"),
        )
        for route in ("$connect", "$disconnect", "$default")
    ]
    aws.lambda_.Permission(
        "signaling-invoke",
        action="lambda:InvokeFunction",
        function=function.name,
        principal="apigateway.amazonaws.com",
        source_arn=api.execution_arn.apply(lambda arn: f"{arn}/*/*"),
    )
    deployment = aws.apigatewayv2.Deployment(
        "signaling-deployment",
        api_id=api.id,
        triggers={"routes": pulumi.Output.all(integration.id, *[route.id for route in routes]).apply(
            lambda values: hashlib.sha1("|".join(values).encode()).hexdigest()
        )},
        opts=pulumi.ResourceOptions(depends_on=routes),
    )
    signaling_stage = aws.apigatewayv2.Stage(
        "signaling-live",
        api_id=api.id,
        name="live",
        deployment_id=deployment.id,
    )
    endpoint = pulumi.Output.all(api.api_endpoint, signaling_stage.id).apply(
        lambda values: f"{values[0]}/live"
    )
    pulumi.export("signaling_websocket", endpoint)
    return endpoint


services = {
    "conta": table("accounts", with_ttl=True, with_stream=True),
    "campanha": table("campaigns", with_stream=True),
    "partidas": table("matches", with_ttl=True, with_stream=True),
    "comunicacoes": table("communications", with_ttl=True),
    "auditoria": table("audit"),
    "signaling": table("signaling", with_ttl=True),
}

audit_dlq = aws.sqs.Queue("audit-events-dlq", name=f"{prefix}-audit-events-dlq", message_retention_seconds=1209600)
communications_dlq = aws.sqs.Queue(
    "communication-events-dlq",
    name=f"{prefix}-communication-events-dlq",
    message_retention_seconds=1209600,
)
outbox_publish_dlq = aws.sqs.Queue(
    "outbox-publish-dlq",
    name=f"{prefix}-outbox-publish-dlq",
    message_retention_seconds=1209600,
)
audit_queue = aws.sqs.Queue(
    "audit-events",
    name=f"{prefix}-audit-events",
    visibility_timeout_seconds=60,
    redrive_policy=audit_dlq.arn.apply(
        lambda arn: json.dumps({"deadLetterTargetArn": arn, "maxReceiveCount": 5})
    ),
)
communications_queue = aws.sqs.Queue(
    "communication-events",
    name=f"{prefix}-communication-events",
    visibility_timeout_seconds=60,
    redrive_policy=communications_dlq.arn.apply(
        lambda arn: json.dumps({"deadLetterTargetArn": arn, "maxReceiveCount": 5})
    ),
)

if is_prod and publish_domain:
    prod_mail()
elif config.get("sesFromEmail"):
    aws.ses.EmailIdentity("ses-from", email=config.get("sesFromEmail"))

def ice_env():
    """STUN/TURN da corrida. TURN só entra com URL e segredo (coturn use-auth-secret);
    o segredo nunca vai para o cloud-config público: a Lambda emite credenciais temporárias."""
    variables = {}
    stun_urls = config.get("stunUrls")
    if stun_urls:
        variables["STUN_URLS"] = stun_urls
    if stack == "dev" and config.get_bool("managedTurn"):
        if config.get("turnUrls") or config.get_secret("turnSecret") is not None:
            raise Exception("managedTurn usa segredo gerado; remova turnUrls e turnSecret externos da dev.")
        variables.update(managed_turn(prefix, root, config))
        pulumi.export("turn_enabled", True)
        return variables
    turn_urls = config.get("turnUrls")
    turn_secret = config.get_secret("turnSecret")
    if turn_urls and turn_secret is not None:
        variables["TURN_URLS"] = turn_urls
        variables["TURN_SECRET"] = turn_secret
        ttl = config.get_int("turnTtlSeconds")
        if ttl:
            variables["TURN_TTL_SECONDS"] = str(ttl)
    pulumi.export("turn_enabled", bool(turn_urls and turn_secret is not None))
    return variables


frontend_bucket = None
frontend = None
if not (is_prod and publish_domain):
    frontend_bucket, frontend = frontend_cdn()

api = open_api(pulumi.Output.concat("https://", frontend.domain_name) if frontend is not None else None)
pool, client, authorizer, google_enabled = players(api)
functions = {}
login_host = pulumi.Output.concat(
    cognito_domain_prefix,
    ".auth.",
    pulumi.Config("aws").get("region") or "sa-east-1",
    ".amazoncognito.com",
)
ses_from = f"noreply@{domain}" if is_prod and publish_domain else (config.get("sesFromEmail") or "")
ses_identity = domain if is_prod and publish_domain else (config.get("sesFromEmail") or domain)
mail_env = {"SES_FROM": ses_from} if ses_from else {}
functions["comunicacoes"] = publish(
    "comunicacoes",
    services["comunicacoes"],
    mail_env,
    ses_identity=ses_identity,
    consume_queues=[communications_queue],
)
functions["campanha"] = publish("campanha", services["campanha"])
functions["partidas"] = publish("partidas", services["partidas"], ice_env())
signaling_endpoint = websocket_signaling(services["signaling"], functions["partidas"])
if frontend_bucket is not None:
    aws.s3.BucketObjectv2(
        "frontend-cloud-config",
        bucket=frontend_bucket.id,
        key="cloud-config.json",
        content=pulumi.Output.all(api.api_endpoint, signaling_endpoint).apply(
            lambda endpoints: json.dumps({
                "api": endpoints[0],
                "signaling": endpoints[1] or "",
                "iceServers": [{"urls": "stun:stun.l.google.com:19302"}],
            })
        ),
        content_type="application/json; charset=utf-8",
        cache_control="no-cache",
    )
if frontend is not None:
    allowed_origins = pulumi.Output.concat(
        "https://",
        frontend.domain_name,
        ",http://localhost:1234,http://127.0.0.1:1234",
    )
    frontend_origin = pulumi.Output.concat("https://", frontend.domain_name)
else:
    allowed_origins = f"https://{domain},https://www.{domain}"
    frontend_origin = f"https://{domain}"
functions["auditoria"] = publish("auditoria", services["auditoria"], consume_queues=[audit_queue])
functions["conta"] = publish(
    "conta",
    services["conta"],
    {
        "COGNITO_DOMAIN": login_host,
        "COGNITO_CLIENT_ID": client.id,
        "COGNITO_CLIENT_SECRET": client.client_secret,
        "COGNITO_POOL_ID": pool.id,
        "GOOGLE_ENABLED": "true" if google_enabled else "false",
        "COMUNICACOES_FUNCTION_NAME": functions["comunicacoes"].name,
        "ALLOWED_ORIGINS": allowed_origins,
        "FRONTEND_ORIGIN": frontend_origin,
    },
    invoke_function=functions["comunicacoes"],
)
event_pipeline(
    [services["conta"], services["campanha"], services["partidas"]],
    audit_queue,
    communications_queue,
    outbox_publish_dlq,
    functions["auditoria"],
    functions["comunicacoes"],
)
api_resource, stage = http_api(api, functions, authorizer)
if is_prod and publish_domain:
    prod_names(api_resource, stage, signaling_endpoint)
