# Limitations and future scope

- Private connector execution is disabled pending credential expiration, secure storage and isolated security acceptance.
- Generated monitoring bundles have not received full deployment acceptance and do not automatically instrument applications.
- Direct telemetry access remains subject to network policy and explicit local allowlisting.
- Current PostgreSQL integration and runtime-role tests require separate isolated test credentials and were not rerun in the latest unit regression.
- External webhook delivery, non-admin GitHub organization installation approval, fresh personal installation and remote HTTPS connector behavior require separate staging acceptance.
- Production deployment and security review remain outstanding. Do not interpret this local demonstration as production readiness.
