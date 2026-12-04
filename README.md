# LearnHarness

LearnHarness is a personal AI tutoring project. Give it a subject or goal and it probes your current understanding, builds a learning path, teaches each step, and checks your progress along the way.

The project runs with self-hosted or OpenAI-compatible models. Chats, uploaded documents, and the knowledge graph remain on the machine where the application is deployed.

## How a session works

1. **Probe.** The tutor asks diagnostic questions to find the edge of your current understanding. Short probing moves on after the third answer; Long probing continues until the tutor has enough context. The mode is selected in Preferences.
2. **Plan.** It creates a dependency map from your current knowledge to the learning goal. You can accept the plan or ask for changes.
3. **Teach.** Each lesson step builds on earlier material and ends with a check question. Incorrect answers receive feedback before the lesson continues.

The application also supports Practice sessions for generated problems and Chat sessions for general questions and answers.

## Features

- **Web search** — optionally use a configured SearXNG instance during a session.
- **Document knowledge** — upload PDF, PPTX, DOCX, Markdown, or text files to personal or shared libraries and search them from a session.
- **Knowledge graph** — store taught propositions and reasoning chains for use across later sessions.
- **English and Japanese** — configure the interface and teaching language per user.
- **Preferences** — control reasoning and probing behavior.
- **User management** — an administrator account can manage users and the shared document library.

## Models

You can configure multiple OpenAI-compatible Chat Completions servers. In **Settings → Models**, choose **Reload models** to discover the IDs currently loaded on every server; no per-model registration is required. A learner selects a server-qualified model when starting a session, and that model remains assigned to the session.

Models exercised during development include Gemma, gpt-oss, and Qwen families through tools such as Ollama and LM Studio. Compatibility depends on the selected model server and its tool-calling implementation.

## Setup

Requirements:

- Node.js 20 or newer
- npm
- An OpenAI-compatible model server
- Docker if using the optional SearXNG configuration

```bash
npm install
cp .env.example .env
npm run build
npm run start
```

Example environment configuration using reserved placeholder domains:

```env
LLM_BASE_URL=https://model.example/v1
LLM_CONTEXT_WINDOW=32768
LLM_MAX_TOKENS=4096
LLM_VISION=false
LLM_REASONING=true

# Additional model servers use the same capability fields with a numeric prefix.
LLM_2_BASE_URL=https://second-model.example/v1
LLM_2_CONTEXT_WINDOW=32768
LLM_2_MAX_TOKENS=4096
LLM_2_VISION=false
LLM_2_REASONING=true

NO_PROXY=model.example,second-model.example,search.example
SESSION_SECRET=replace-with-at-least-32-random-characters
LH_ADMIN_USERNAME=your-admin-username
SEARCH_PROVIDER=searxng
SEARXNG_URL=https://search.example
```

Copy `.env.example` to `.env` and replace every placeholder with values for your own environment. Do not commit secrets.

`LLM_MODEL` and `LLM_2_MODEL` are optional migration seeds. After signing in, use **Settings → Models → Reload models**, choose the account's default model, and set per-server Thinking, Temperature, Top-p, output-token, context-window, and vision defaults. Successful discoveries persist across restarts; if one server is offline, its last successful list is retained.

`npm run smoke:llm` verifies that the primary model can answer and call a tool. See [DEPLOY.md](DEPLOY.md) for deployment details.

## Development

```bash
npm run dev
npm test
npm run typecheck
```

Additional technical details are available in [docs/development.md](docs/development.md) and [docs/architecture.md](docs/architecture.md).

## License

[AGPL-3.0](LICENSE). Based on the LearnHarness project by Amos Blomqvist.
