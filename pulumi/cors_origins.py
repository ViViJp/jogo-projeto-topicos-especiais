def cors_origins(official_domain, temporary_origin):
    if temporary_origin:
        return [temporary_origin, "http://localhost:1234", "http://127.0.0.1:1234"]
    return [f"https://{official_domain}", f"https://www.{official_domain}"]
