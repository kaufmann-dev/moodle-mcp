# Moodle MCP

[Get your token](#get-your-token) · [Connect Claude](#connect-claude) · [What it can do](#what-it-can-do) ·
[Run locally](#run-locally) · [Coolify Deployment](#coolify-deployment)

A hosted, read-only MCP server for one Moodle site. Students connect Claude to it and ask about
courses, files, deadlines, grades and forums, with nothing to install.

## Get your token

Moodle issues the token its mobile app uses. It usually expires after 12 weeks; then repeat these
steps and replace the key in Claude.

1. Sign in to Moodle in a browser.
2. Open this address, with your Moodle address in front:

   ```text
   <MOODLE_URL>/admin/tool/mobile/launch.php?service=moodle_mobile_app&passport=1&urlscheme=moodlemobile&confirmed=1
   ```

3. Right-click the link that opens the app and copy its address. It starts with
   `moodlemobile://token=`.

Treat this link like a password. The RSS key under "Security keys" in Moodle does not work here.

## Connect Claude

**Claude on the web, desktop and phone:** open Customize → Connectors → Add custom connector, enter
`<ORIGIN>/mcp`, choose "API key" sent as "Authorization: Bearer", and paste the copied link. A
connector added once is available in all Claude apps.

**Claude Code:**

```sh
claude mcp add -s user --transport http moodle <ORIGIN>/mcp --header "Authorization: Bearer <copied link>"
```

Then ask, for example, "What do I have to hand in this month?"

## What it can do

| Task                | Tools                                                                  |
| ------------------- | ---------------------------------------------------------------------- |
| Courses and content | `list_courses`, `get_course`, `search_materials`, `open_activity`      |
| Read files          | `read_file`: documents as text, PDF pages and pictures as images       |
| Download files      | `download_files`: any type, one file or whole courses as a ZIP         |
| Deadlines and work  | `get_calendar`, `list_assignments`, `list_quizzes`, `get_quiz_attempt` |
| Grades              | `get_grades`                                                           |
| Forums and messages | `list_discussions`, `read_discussion`, `get_messages`                  |
| What is new         | `list_changes`, `get_notifications`                                    |

- It cannot submit, post, change or delete anything.
- Download links work for one hour, without signing in. A restart of the server ends them early.
- Two lookups can leave a trace, as in the Moodle app: opening a forum thread can mark its posts as
  read, and checking assignments can create an empty entry that still shows as "No submission".
- The server keeps tokens only in memory and never writes them to disk or logs.

## Run locally

Requires Node.js 26 and pnpm.

```sh
pnpm install
cp .env.example .env
pnpm dev
```

| Command      | Purpose                                                               |
| ------------ | --------------------------------------------------------------------- |
| `pnpm check` | Check types                                                           |
| `pnpm lint`  | Check formatting                                                      |
| `pnpm test`  | Run the tests against a simulated Moodle                              |
| `pnpm smoke` | Try the tools on the real Moodle with `MOODLE_TOKEN`, without content |

## Coolify Deployment

| Setting        | Value    |
| -------------- | -------- |
| Build Pack     | Railpack |
| Base Directory | `/`      |
| Site type      | Dynamic  |
| Ports Exposes  | `3000`   |

Run a single instance: download links live in its memory.

| Environment variable | Required | Purpose                                                         |
| -------------------- | -------- | --------------------------------------------------------------- |
| `MOODLE_URL`         | Yes      | Address of the Moodle site, with `https://`                     |
| `ORIGIN`             | Yes      | Public address of this server, used for download links          |
| `TIMEZONE`           | No       | Time zone of dates and deadlines, default `Europe/Vienna`       |
| `PORT`               | No       | Port the server listens on, default `3000`; match Ports Exposes |
