# Transfer checks

- Download moves bytes from the server into controlled artifact storage. Upload moves one authorized artifact onto the server. File contents can leave the private network. Honor data residency and export controls.
- Use only relative paths returned under an authorized root. Never bypass a refusal using another spelling, a symbolic link, a junction, an alternate stream, a different identity or a command.
- If the target has changed since inspection, preserve the user's original file. Report the conflict, read fresh metadata and prepare a new preview only if a change is still intended. Never drop expectedVersion to force replacement.
- If a file is too large, quarantined or expires, report the specific constraint. Do not split it, change its extension or encode it to evade checks.
- For a failed digest check, stop and report an integrity failure. For a lost receipt after dispatch, inspect `ssh_get_job` and authorized destination metadata. A matching digest shows current contents, not who wrote them. Never automatically retry an uncertain upload.
- If an action would place a file in a privileged startup, code, configuration or authentication location, use only a separately approved deployment workflow when explicitly requested. Ordinary file access does not authorize a deployment.

For an authorized host integration, use the same OAuth client and grant for the transfer and tool call. Stage up to 1 MiB via POST /api/v1/ssh/files with content type application/octet-stream and X-SSH-Target set by the host. Use the returned artifactId with ssh_upload_file in create mode. Retrieve a successful download with GET /api/v1/ssh/files/{artifactId} before expiry. The host handles authorization. Do not include credentials in tool arguments. The first release refuses replace, archive, executable and active content. Only approved regular files in a granted root qualify.
