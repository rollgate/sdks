# Rollgate SDK Test Harness

Contract tests of the server SDKs (Node.js, Go, Python, Java, .NET) against a real Rollgate
API. There is no mock: the expected values are what the same API answers to a plain HTTP
request, and a proxy only injects faults (5xx, dropped, truncated and slow answers, cut
streams).

```
tests (Go) ── admin API ──────────────► Rollgate API
    │                                        ▲
    └── commands ──► test service (SDK) ──► proxy
```

```bash
CONTRACT_API_URL=http://localhost:4000 test-harness/run-live.sh           # all
CONTRACT_API_URL=http://localhost:4000 test-harness/run-live.sh sdk-go    # one
```

The API must be a throwaway one: every run registers a user and creates a project.

What the SDKs get wrong today is listed in `internal/live/known_test.go`, each with the
failure it must give. A different failure is a new defect; when a test passes, its entry has
to be removed.

CI: the `sdk-contract` workflow of the API repository runs this on every change of the API,
and by hand with a commit of this repository.

The browser SDKs are not covered yet: `browser-adapter` and `browser-entity*` are kept for that.

## HTTP Protocol

Test services expose a simple HTTP interface:

| Method | Endpoint | Description      |
| ------ | -------- | ---------------- |
| GET    | `/`      | Health check     |
| POST   | `/`      | Execute command  |
| DELETE | `/`      | Cleanup/shutdown |

### Commands

```json
// Initialize SDK
{
  "command": "init",
  "config": {
    "apiKey": "test-key",
    "baseUrl": "http://localhost:9000",
    "refreshInterval": 0,
    "enableStreaming": false,
    "timeout": 5000
  },
  "user": { "id": "user-1", "email": "test@example.com" }
}

// Check flag
{
  "command": "isEnabled",
  "flagKey": "feature-x",
  "defaultValue": false
}

// Identify user
{
  "command": "identify",
  "user": { "id": "user-2", "attributes": { "plan": "pro" } }
}

// Other commands
{ "command": "reset" }
{ "command": "getAllFlags" }
{ "command": "getState" }
{ "command": "close" }
```

### Responses

```json
// isEnabled
{ "value": true }

// getAllFlags
{ "flags": { "feature-x": true, "feature-y": false } }

// getState
{
  "isReady": true,
  "circuitState": "closed",
  "cacheStats": { "hits": 10, "misses": 2 }
}

// Error
{ "error": "AuthenticationError", "message": "Invalid API key" }
```

## Adding a New SDK Test Service

1. Create a directory: `packages/sdk-XXX/test-service/`
2. Implement HTTP server with the protocol above
3. Add its build to `run-live.sh`

### Example (TypeScript)

```typescript
import { createServer } from "http";
import { RollgateClient } from "@rollgate/sdk-XXX";

let client: RollgateClient | null = null;

const server = createServer(async (req, res) => {
  if (req.method === "GET") {
    res.writeHead(200);
    res.end(JSON.stringify({ success: true }));
    return;
  }

  if (req.method === "POST") {
    const body = await getBody(req);
    const cmd = JSON.parse(body);
    const result = await handleCommand(cmd);
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify(result));
    return;
  }

  if (req.method === "DELETE") {
    if (client) await client.close();
    client = null;
    res.writeHead(200);
    res.end();
  }
});

server.listen(process.env.PORT || 8000);
```
