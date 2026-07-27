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
