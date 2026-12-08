# Security policy

## Reporting a vulnerability

Please report vulnerabilities privately through
[GitHub security advisories](https://github.com/bestagentkits/agentkit-mcp/security/advisories/new).
Do not open a public issue for a suspected vulnerability. We aim to acknowledge reports within three
business days.

## Scope and trust boundaries

- The gateway is an OAuth resource server. It accepts only tokens issued by its configured
  authorization server for its own resource URL, and it never forwards those tokens upstream.
- Tool and resource annotations are hints; every operation is authorized on the server.
- Skill scripts are distributed as data and are never executed by the gateway.
- **Self-hosted operators control their instance.** An operator can read anything their instance
  stores or serves, including content a user was legitimately entitled to. This is not DRM:
  upstream services enforce access to official distribution and updates.

## Handling secrets

Never commit credentials. Configuration secrets belong in Worker secret bindings, Docker secrets or
an encrypted store. CI runs secret scanning on every pull request.
