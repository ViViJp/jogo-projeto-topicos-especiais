"""Relay coturn da stack dev; segredo compartilhado fica fora do user-data."""

import json
from pathlib import Path

import pulumi
import pulumi_aws as aws
import pulumi_random as random


def managed_turn(prefix: str, root: Path, config: pulumi.Config):
    vpc = aws.ec2.Vpc(
        "turn-vpc",
        cidr_block="10.78.0.0/16",
        enable_dns_support=True,
        enable_dns_hostnames=True,
    )
    gateway = aws.ec2.InternetGateway("turn-internet-gateway", vpc_id=vpc.id)
    subnet = aws.ec2.Subnet(
        "turn-public-subnet",
        vpc_id=vpc.id,
        cidr_block="10.78.1.0/24",
        map_public_ip_on_launch=True,
    )
    route_table = aws.ec2.RouteTable(
        "turn-public-routes",
        vpc_id=vpc.id,
        routes=[aws.ec2.RouteTableRouteArgs(
            cidr_block="0.0.0.0/0",
            gateway_id=gateway.id,
        )],
    )
    route_association = aws.ec2.RouteTableAssociation(
        "turn-public-route-association",
        subnet_id=subnet.id,
        route_table_id=route_table.id,
    )

    password = random.RandomPassword(
        "turn-shared-secret",
        length=48,
        special=False,
        keepers={"rotation": config.get("turnRotation") or "1"},
    )
    secret = aws.secretsmanager.Secret(
        "turn-shared-secret-store",
        name=f"{prefix}-turn-shared-secret",
        recovery_window_in_days=7,
    )
    version = aws.secretsmanager.SecretVersion(
        "turn-shared-secret-version",
        secret_id=secret.id,
        secret_string=password.result,
    )

    role = aws.iam.Role(
        "turn-instance-role",
        assume_role_policy=json.dumps({
            "Version": "2012-10-17",
            "Statement": [{
                "Effect": "Allow",
                "Principal": {"Service": "ec2.amazonaws.com"},
                "Action": "sts:AssumeRole",
            }],
        }),
    )
    aws.iam.RolePolicyAttachment(
        "turn-ssm",
        role=role.name,
        policy_arn="arn:aws:iam::aws:policy/AmazonSSMManagedInstanceCore",
    )
    secret_access = aws.iam.RolePolicy(
        "turn-read-secret",
        role=role.id,
        policy=secret.arn.apply(lambda arn: json.dumps({
            "Version": "2012-10-17",
            "Statement": [{
                "Effect": "Allow",
                "Action": "secretsmanager:GetSecretValue",
                "Resource": arn,
            }],
        })),
    )
    metrics_access = aws.iam.RolePolicy(
        "turn-publish-health",
        role=role.id,
        policy=json.dumps({
            "Version": "2012-10-17",
            "Statement": [{
                "Effect": "Allow",
                "Action": "cloudwatch:PutMetricData",
                "Resource": "*",
                "Condition": {"StringEquals": {"cloudwatch:namespace": "FleshToChrome/TURN"}},
            }],
        }),
    )
    profile = aws.iam.InstanceProfile("turn-instance-profile", role=role.name)

    ingress = [
        aws.ec2.SecurityGroupIngressArgs(
            protocol=protocol,
            from_port=port_start,
            to_port=port_end,
            cidr_blocks=["0.0.0.0/0"],
            description=description,
        )
        for protocol, port_start, port_end, description in [
            ("udp", 3478, 3478, "TURN UDP"),
            ("tcp", 3478, 3478, "TURN TCP"),
            ("udp", 49160, 49259, "TURN relay allocations"),
        ]
    ]
    security_group = aws.ec2.SecurityGroup(
        "turn-security-group",
        vpc_id=vpc.id,
        ingress=ingress,
        egress=[aws.ec2.SecurityGroupEgressArgs(
            protocol="-1", from_port=0, to_port=0, cidr_blocks=["0.0.0.0/0"],
        )],
    )
    address = aws.ec2.Eip("turn-address", domain="vpc")
    ami = aws.ec2.get_ami(
        most_recent=True,
        owners=["099720109477"],
        filters=[
            {"name": "name", "values": ["ubuntu/images/hvm-ssd-gp3/ubuntu-noble-24.04-amd64-server-*"]},
            {"name": "virtualization-type", "values": ["hvm"]},
        ],
    )
    bootstrap = (root / "turn" / "bootstrap.sh").read_text().replace(
        "__TURN_HEALTH_SCRIPT__", (root / "turn" / "health.py").read_text().rstrip(),
    )
    user_data = pulumi.Output.all(address.public_ip, secret.arn, version.version_id).apply(
        lambda values: bootstrap
            .replace("__TURN_PUBLIC_IP__", values[0])
            .replace("__TURN_SECRET_ARN__", values[1])
            .replace("__TURN_SECRET_VERSION__", values[2])
    )
    instance = aws.ec2.Instance(
        "turn-instance",
        ami=ami.id,
        instance_type=config.get("turnInstanceType") or "t3.small",
        subnet_id=subnet.id,
        associate_public_ip_address=True,
        vpc_security_group_ids=[security_group.id],
        iam_instance_profile=profile.name,
        user_data=user_data,
        user_data_replace_on_change=True,
        monitoring=True,
        metadata_options=aws.ec2.InstanceMetadataOptionsArgs(http_tokens="required"),
        root_block_device=aws.ec2.InstanceRootBlockDeviceArgs(
            volume_size=12,
            volume_type="gp3",
            encrypted=True,
        ),
        tags={"Project": "FleshToChrome", "Component": "TURN", "Environment": "dev"},
        opts=pulumi.ResourceOptions(depends_on=[version, secret_access, metrics_access, route_association]),
    )
    aws.ec2.EipAssociation("turn-address-association", allocation_id=address.id, instance_id=instance.id)

    alert_topic = aws.sns.Topic("turn-alerts", name=f"{prefix}-turn-alerts")
    alert_email = config.get("turnAlertEmail")
    if alert_email:
        aws.sns.TopicSubscription(
            "turn-alert-email",
            topic=alert_topic.arn,
            protocol="email",
            endpoint=alert_email,
        )
    else:
        pulumi.log.warn(
            "TURN sem turnAlertEmail: os alarmes CloudWatch não terão destinatário de e-mail."
        )
    pulumi.export("turn_alert_email_configured", bool(alert_email))
    for name, metric, statistic, period, threshold in [
        ("health", "StatusCheckFailed", "Maximum", 300, 1),
        ("cpu", "CPUUtilization", "Average", 300, 80),
        ("traffic", "NetworkOut", "Sum", 3600, 500_000_000),
    ]:
        aws.cloudwatch.MetricAlarm(
            f"turn-{name}-alarm",
            name=f"{prefix}-turn-{name}",
            namespace="AWS/EC2",
            metric_name=metric,
            statistic=statistic,
            period=period,
            evaluation_periods=1 if name == "traffic" else 2,
            comparison_operator="GreaterThanOrEqualToThreshold",
            threshold=threshold,
            dimensions={"InstanceId": instance.id},
            treat_missing_data="breaching" if name == "health" else "notBreaching",
            alarm_actions=[alert_topic.arn],
        )
    aws.cloudwatch.MetricAlarm(
        "turn-process-alarm",
        name=f"{prefix}-turn-process",
        namespace="FleshToChrome/TURN",
        metric_name="CoturnActive",
        statistic="Minimum",
        period=300,
        evaluation_periods=1,
        comparison_operator="LessThanThreshold",
        threshold=1,
        dimensions={"InstanceId": instance.id},
        treat_missing_data="breaching",
        alarm_actions=[alert_topic.arn],
    )
    aws.cloudwatch.MetricAlarm(
        "turn-allocation-alarm",
        name=f"{prefix}-turn-allocation",
        namespace="FleshToChrome/TURN",
        metric_name="CoturnAllocate",
        statistic="Minimum",
        period=60,
        evaluation_periods=3,
        comparison_operator="LessThanThreshold",
        threshold=1,
        dimensions={"InstanceId": instance.id},
        treat_missing_data="breaching",
        alarm_actions=[alert_topic.arn],
    )

    urls = address.public_ip.apply(
        lambda ip: f"turn:{ip}:3478?transport=udp,turn:{ip}:3478?transport=tcp"
    )
    pulumi.export("turn_public_ip", address.public_ip)
    pulumi.export("turn_instance_id", instance.id)
    pulumi.export("turn_urls", urls)
    pulumi.export("turn_alert_topic", alert_topic.arn)
    return {"TURN_URLS": urls, "TURN_SECRET": password.result, "TURN_TTL_SECONDS": "3600"}
