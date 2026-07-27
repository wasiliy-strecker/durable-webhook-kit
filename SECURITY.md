# Security policy

## Reporting

Please report suspected vulnerabilities privately through GitHub Security
Advisories instead of opening a public issue.

## Scope

Security-sensitive areas include signature verification, destination
resolution, redirect handling, private-network blocking, secret handling,
response-body limits, and replay behavior.

No real signing secrets or production destination URLs belong in this
repository. Tests and examples must use generated or explicitly fake values.

## Outbound request policy

The default HTTP transport requires HTTPS, resolves every destination before
connecting, rejects the request if any answer is non-public, and pins one
validated address for the connection. Redirects are never followed.

Private-network and insecure-HTTP overrides are intended only for controlled
local tests. Applications that enable either override accept responsibility
for restricting who can configure destinations.

Destination providers should return secrets from an external secret manager.
Worker observer events intentionally omit URLs, headers, payload bodies, and
secrets.
