# free.ai

Ek chhota sa gateway jo **OpenCode CLI** ko backend me chalata hai (`opencode serve`) aur uske
saamne ek **OpenAI-compatible API** deta hai. Matlab aap kisi bhi IDE / tool / script se
(jo OpenAI API format bolta hai) kisi bhi model ko call kar sakte hain, aur peeche sab kuch
OpenCode hi handle karta hai.

```
Any IDE / app  --(OpenAI API)-->  gateway (this project)  -->  opencode serve  -->  any model
                                                                                    (opencode, OpenAI,
                                                                                     Anthropic, local ...)
```

Zero dependencies: sirf Node.js (>= 18) aur `opencode` CLI chahiye.

## Quick start

```powershell
# 1. Models / providers dekhein (OpenCode se)
opencode models

# 2. Gateway start karein (ye khud `opencode serve` spawn karega)
npm start
```

Aapko kuch is tarah ka output milega:

```
  OpenCode API Gateway is running
  Gateway      : http://127.0.0.1:3210
  OpenCode     : http://127.0.0.1:4096 (managed by gateway)
  ...
    POST http://127.0.0.1:3210/v1/chat/completions   (OpenAI-compatible)
```

## IDE / client me kaise use karein

Kisi bhi tool me jo "OpenAI compatible" provider support karta hai (Continue, Cline,
Roo Code, JetBrains AI Assistant, Chatbox, Open WebUI, LangChain, LlamaIndex, etc.):

| Setting  | Value                                  |
| -------- | -------------------------------------- |
| Base URL | `http://127.0.0.1:3210/v1`              |
| API key  | kuch bhi (jab tak `GATEWAY_API_KEY` set nahi hai) |
| Model    | `opencode/deepseek-v4.1-flash-free` (ya jo `GET /v1/models` me ho) |

`GET /v1/models` se saari available models ki list mil jati hai.

## WebUI (test karne ke liye)

Gateway ek ready-made chat UI bhi serve karta hai:

```
http://127.0.0.1:3210
```

Isme model dropdown, streaming toggle, API key field (agar `GATEWAY_API_KEY` set ho) aur chat history hai.
Ye UI wahi `/v1/chat/completions` endpoint use karta hai jo baaki clients use karte hain, isliye
jo yahan test hoga wahi kisi bhi IDE me kaam karega.

## Endpoints

| Method | Path                   | Kya karta hai                                                              |
| ------ | ---------------------- | -------------------------------------------------------------------------- |
| GET    | `/`                    | WebUI (browser me kholen)                                                  |
| GET    | `/health`              | Gateway aur OpenCode server ka status                                      |
| GET    | `/v1/models`           | Available models (OpenAI format)                                           |
| POST   | `/v1/chat/completions` | OpenAI-compatible chat; `stream: true` bhi supported. Internally ek short-lived session use karta hai, isliye free models bhi kaam karte hain |
| POST   | `/api/generate`        | Raw one-shot: `{ "prompt": "...", "model": { "providerID": "...", "id": "..." } }` (direct generate API â€” free models pe iska apna quota lag sakta hai) |
| ANY    | `/opencode/*`          | Poora OpenCode HTTP API direct (sessions, files, PTY, events, ...)          |

## Examples

```powershell
# Simple chat
curl.exe http://127.0.0.1:3210/v1/chat/completions `
  -H "Content-Type: application/json" `
  -d '{\"model\":\"opencode/deepseek-v4.1-flash-free\",\"messages\":[{\"role\":\"user\",\"content\":\"Hello!\"}]}'

# Raw generate
curl.exe http://127.0.0.1:3210/api/generate `
  -H "Content-Type: application/json" `
  -d '{\"prompt\":\"Explain recursion in one line\"}'

# Full OpenCode API (gateway auth handle karta hai)
curl.exe http://127.0.0.1:3210/opencode/api/model

# Sessions create + prompt via the proxy
curl.exe -X POST http://127.0.0.1:3210/opencode/api/session -H "Content-Type: application/json" -d "{}"
```

PowerShell me JSON escaping ki jagah body ko file me rakh kar `-d "@body.json"` use karna aasan hota hai.

## Configuration (environment variables)

| Variable            | Default     | Description                                                        |
| ------------------- | ----------- | ------------------------------------------------------------------ |
| `GATEWAY_HOST`      | `127.0.0.1` | Gateway kis host pe listen kare (`0.0.0.0` = network pe available)  |
| `GATEWAY_PORT`      | `3210`      | Gateway port                                                       |
| `GATEWAY_API_KEY`   | _(empty)_   | Set karein to clients ko `Authorization: Bearer <key>` bhejna hoga  |
| `OPENCODE_PORT`     | `4096`      | `opencode serve` ka port (jab gateway khud spawn karta hai)         |
| `OPENCODE_HOSTNAME` | `127.0.0.1` | `opencode serve` ka hostname                                       |
| `OPENCODE_BIN`      | `opencode`  | opencode executable                                                |
| `OPENCODE_URL`      | _(empty)_   | Pehle se chal rahe server se connect karein (spawn nahi hoga)       |
| `OPENCODE_PASSWORD` | _(empty)_   | Us server ka password (jab `OPENCODE_URL` de rahe hain)             |

### Pehle se chal rahe OpenCode server se connect karna

```powershell
opencode serve --hostname 127.0.0.1 --port 4096
# output: server password <PASSWORD>

$env:OPENCODE_URL = "http://127.0.0.1:4096"
$env:OPENCODE_PASSWORD = "<PASSWORD>"
npm start
```

## "Kisi bhi model" kaise?

Model list OpenCode se aati hai. Kisi provider ko add karne ke liye:

```powershell
opencode auth login      # OpenAI, Anthropic, Google, OpenRouter, etc. ke keys add karein
opencode models          # available models dekhein
```

Uske baad wahi models gateway ke `/v1/models` me aa jayenge aur aap unhe kisi bhi client se
call kar sakte hain. Local models (jaise `magnitude`) bhi isi list ka hissa hote hain agar
unka local inference server chal raha ho.

## Free models aur 429 error

Agar aapko `429 Too Many Requests: Free usage limit reached` milta hai to wo OpenCode ke
free-model API quota ki wajah se hota hai, gateway ke code ki wajah se nahi:

- Direct generate API (`/api/experimental/generate/text`, yani `/api/generate` route) ka apna
  free quota hai jo jaldi khatam hota hai.
- Isliye `/v1/chat/completions` internally **session-based generation**
  (`/api/session/{id}/generate`) use karta hai â€” wahi raasta jo OpenCode CLI khud use karta
  hai. Isse free models normally kaam karte hain.
- Agar kisi route pe phir bhi 429 aaye: thodi der wait karein (quota window reset hota hai),
  apna provider key add karein (`opencode auth login`), ya OpenCode Go subscribe karein.
