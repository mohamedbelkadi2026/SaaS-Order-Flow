# Optional private NearYa transport

The main application can route only its NearYa HTTPS connections through a separate private Railway service. The default remains direct connections until `NEARYA_RELAY_HOST` is configured. Ameex and all other carriers keep their existing clients and network route.

The relay is a fixed TCP forwarder to `nearya.express:443`. TLS terminates at NearYa with certificate and hostname verification enabled. The relay receives encrypted bytes, has no database or carrier credentials, and must have no public domain or public TCP proxy. Existing NearYa pacing and Retry-After handling remain enabled; the relay does not retry parcel creation.

## Deployment and verification

1. Deploy the same repository revision as a separate service using `Dockerfile.nearya`. Clear any previous custom start command. No application secrets or database variables are needed. TCP listens on 7443 and HTTP health on `$PORT` (default 3000), path `/health`.
2. Confirm the service's private Railway hostname and keep the service private. Verify a read-only `GET https://nearya.express/api/region` through the relay from the main service using end-to-end TLS with SNI `nearya.express` and certificate verification. Compare against a direct request before changing the main app's environment.
3. Only after that read-only check succeeds, set `NEARYA_RELAY_HOST=<service>.railway.internal` and `NEARYA_RELAY_PORT=7443` on the main app, and deploy this revision. Do not change main-service static outbound IP settings, region, other carrier variables, or global TLS settings.
4. Check authenticated NearYa region access and authenticated Ameex city access without creating shipments. For a real shipment test, first verify the chosen order does not already exist in NearYa: a previous timed-out POST may have created it.

Remove the two NearYa relay variables to restore the direct NearYa route. No other carrier configuration needs to change.

## Validation

`node --import tsx --test test/nearya-relay.test.ts test/nearya-backoff.test.ts test/carrier-isolation.test.ts`

These tests cover fixed destination, opaque forwarding, connection limits/cleanup, certificate verification, private-host validation, request pacing, and account/carrier isolation. They do not establish live shipment acceptance; that requires deployment verification.
