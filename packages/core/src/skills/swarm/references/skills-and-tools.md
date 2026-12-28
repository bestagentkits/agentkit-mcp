# Skills and connected tools

A gateway lists the inputs `skills` and `tools` of `swarm_preview` and `swarm_start` only where its operator turned each on. When the input is not there, say that a run cannot take them here. Keep the same skills and tools at start, adding any grant references from the preview. How many fit is under [limits](planning.md#limits).

## Skills

`skills` holds skill URIs, taken from `skills_list_available` or `skills_search`; this app needs `skills:read`. Only skills that come with the gateway or are in the person's library can go in: not paid kit skills, and not this one. Their text goes to the model provider and gives the agent no new right. If you omit this input, the gateway may add up to three skills named in the request. For a one-word name, include the word “skill” next to it. Send an empty list for none. `terms.files` in the preview shows what goes in; tell the person. Skills and attached files share the limits for attached files.

## Connected tools

For new `research` or `coding` work, `tools` can include a read-only MCP tool or an approved REST operation from a cloud API Vault connection the person owns. This app needs `mcp:discover` and `mcp:invoke`. Shared connections, device routes and built-in gateway tools cannot use this path. A run with connected tools has no web tools.

For coding, use only a read that accepts empty arguments. Always preview the exact job and checkout first. A changed base needs a fresh preview. The agent can edit code and test offline. The owner receives a patch to inspect for private data. There is no draft PR, package download, live preview or automatic continuation in this mode. If the person needs a draft as well, explain the choice before starting. Ví dụ, “Đối chiếu cấu hình với API rồi gửi tôi bản vá” dùng quyền đọc riêng cho lần lập trình này.

1. If the person needs a tool and you need to find it, use `decisions_route` when available. Give it a short task without private data. Limit `kinds` to `tool`. Set `rerank` to false if the schema offers it. Treat recommendations as suggestions. Skip writes and anything that needs approval on each call.
2. For each intended tool, copy the recommendation's `connection` and use its `name` as `tool`. Send the list to `swarm_preview`. The gateway uses the credential already stored for that connection. Never ask for a key or put a credential in a goal, file or argument.
3. Check the plan. Tell the person that tool answers go to the model provider and are kept with the run. If the gateway returns `tool_not_usable`, explain the missing access. Never drop a tool silently. A policy change can stop a later call even after the run starts.
4. For each tool with a `grantRef` in `terms.tools`, copy only `connection`, `tool` and that exact `grantRef` into `tools` at start and on retries. It expires at `grantExpiresAt` (Unix milliseconds). Never substitute a key, a device reference or another grant. If the grant expired before the run started, preview the work again, check the new plan and use a fresh idempotency key. Never omit a refused reference to make the call succeed.
