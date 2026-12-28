<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/assets/cramsesh_banner_dark.png">
    <source media="(prefers-color-scheme: light)" srcset="docs/assets/cramsesh_banner_light.png">
    <img src="docs/assets/cramsesh_banner_light.png" alt="Cramsesh — AP prep made EZ" width="640">
  </picture>
</p>

<p align="center"><strong>AP prep made EZ.</strong></p>

Cramsesh is a study app for AP exams. It teaches a topic from where your understanding actually is, quizzes you on your reasoning, grades free-response work against official scoring, and keeps a knowledge graph of what you have learned.

## What it does

- **Teach.** A session starts by probing what you already understand, then plans a route to your goal and teaches one reasoning step at a time. Each step builds on something you already know, and the plan adapts when your understanding turns out different.
- **Quiz.** Practice and test-prep sessions pose problems that require the right knowledge to come to mind without being named first. You explain your reasoning as you work, and the tutor responds to how you reasoned, not just to the final answer.
- **Remember.** What you learn accumulates in a knowledge graph of claims and the premises that lead to them, with links back to the sessions that produced it. Later sessions can teach and set problems from it instead of starting from scratch.

## What Cramsesh adds

Cramsesh is a fork of LearnHarness rebuilt around AP exam prep, with a light mode and a warm cream-and-blue theme.

- **AP prep mode.** Add an AP course by name; the tutor finds College Board's current Course and Exam Description, saves it, and proposes the official units and topics for you to confirm. Readiness is tracked per topic, per unit and per course across sittings.
- **Released free-response questions.** Practise real released College Board free-response questions, with the official scoring guideline used for grading. The question appears as the original paper page, so figures and formatting are exactly the official ones.
- **Generated free-response questions.** When no unused released question covers a topic, the tutor writes a new free-response question in the AP style, complete with the solution and the full rubric.
- **A calculator in every session.** One button opens a TI-84-style graphing calculator that works offline, with Desmos Graphing and Desmos Scientific (the College Board versions) as tabs beside it. It floats over the lesson on a computer and fills the screen on a phone.
- **Drawn figures.** A question that needs a graph, diagram or construction gets a figure drawn and checked before the question is asked.
- **Grading of your reasoning.** Free-response work is graded every scoring point, point by point, against the official rubric or the tutor's committed rubric. A right answer with missing working or justification earns no point. Multiple-choice reasoning is graded too: a right pick reached by flawed reasoning counts as a miss.
- **Direct web search.** Every conversation tutor can search the web and read a page inside its reply when a fact may have changed. A switch under Settings → Agent turns this off.
- **Your class sites, browsed for you.** Cramsesh has its own Chrome — the Chrome already installed on the computer running Cramsesh — opened from Settings → Browser or the Browser door and signed in once to your class sites and Google accounts. Any tutor can send a browsing agent to a class site — Canvas, Schoology, Google Classroom, a textbook site — to find a unit's files and problems and save them where the current mode uses them. You watch it work in a side panel and can take over to sign in, pass a human check or do something yourself. It only looks and saves: it never types an answer, submits, posts or starts a timed attempt, and it stays out of mail and account pages. After you confirm where a class lives, later runs go straight there.
- **Tests built from your whole folder.** Test prep reads every page of your materials — outline, slides, PDFs and scans — and proposes a plan of the skills and facts the test can ask about, keeping anything it judged noise in a recoverable **Left out** list. Attach or change the test's folder and re-sweep it for what is new; readiness is tracked per point and a printable cheat sheet is built from the confirmed plan.
- **Practice from your own class material.** In AP, problems the browsing agent pulls from your class sites are used as a style guide for that unit's practice questions, while the official papers and scoring stay untouched.
- **Study boxes.** Tests and AP courses have their own pages and folders in the sidebar instead of mixing into the chat list, and the knowledge graph groups each course's or test's sessions together.
- **The rest of the fork's work.** Light mode and readability fixes, a running token counter for each session, Teach from your materials (the teacher uses the files and folders you point it at), a visual file and folder picker in the web version, selecting several sessions to delete at once, and Windows scripts for setup and autostart.

## Screenshots

A teaching session: the tutor explains the limit definition, then checks the reasoning with a question.

![A Cramsesh teaching session, with a quiz question about derivatives](docs/assets/teaching-session.png)

The knowledge graph: ideas from your sessions, and the reasoning chains that connect them.

![The Cramsesh knowledge graph for limits and derivatives](docs/assets/knowledge-graph.png)

## Download

Get the newest version from the [latest release](https://github.com/Kevin09sun/cramsesh/releases/latest) page. Under **Assets**, download the file for your computer (ignore the small `.yml` and `.blockmap` files).

- **Windows 10 or 11 (64-bit):** download the `Cramsesh-…-x64-setup.exe` file and open it. It installs in one click, just for your account, with no administrator password; afterwards Cramsesh is in your Start menu. The app isn't signed yet, so the first time you may see two warnings:
  - Your browser may say the file isn't commonly downloaded. Choose to keep it.
  - Windows may show **Windows protected your PC**. Click **More info**, then **Run anyway**.
- **Linux (64-bit):** on Debian or Ubuntu, download the `.deb` and open it to install. Otherwise download the `.AppImage`, allow it to run as a program in the file's Properties, then open it.
- **macOS:** not available yet.

The very first time, the window can take up to a minute to appear, so give it time. After that it opens in a few seconds. The Windows and Linux apps check for new versions themselves and offer to install them.

**What you need**

- **An AI key.** When Cramsesh opens, click **Add a provider key**. No AI subscription? Click **Get a free key** and sign in with a Google account to make a free Gemini key. Paste it in, then pick the model marked **Suggested** in each of the three lists. A short guide to the study modes follows; the **?** beside the logo brings it back. See [Start free](docs/getting-started.md#start-free).
- **Google Chrome**, only if you want Cramsesh to browse your class sites (Canvas, Schoology or Google Classroom). Everything else works without it.

**Former LearnHarness desktop users:** quit and uninstall the old desktop app before launching Cramsesh. Cramsesh has its own app identity; it uses an existing LearnHarness profile only when no Cramsesh profile exists yet, so your sessions and settings stay where they are.

## Run from source

You need Node.js and npm. CI and release builds use Node 26.

```bash
npm ci
npm run dev        # http://localhost:3000
npm test           # fixtures and fake providers
```

See the [documentation index](docs/README.md) for all guides, [development](docs/development.md) for setup and checks, [getting started](docs/getting-started.md) for model setup, files and notes imports, and [desktop builds and releases](docs/desktop-release.md) for packaging.

## Your keys, your data

- **Start free.** No AI subscription needed: a free Google Gemini key covers every model slot, within Google's free-tier limits. See [Start free](docs/getting-started.md#start-free).
- **Your keys and models.** There is no Cramsesh subscription or markup. Use provider API keys, supported subscription connections in the desktop app, an installed [Claude Code CLI](docs/claude-code.md), or a [custom OpenAI-compatible endpoint](docs/custom-providers.md), including a local model server. Billing depends on your provider, CLI configuration, subscription, or local setup.
- **Local storage.** Your chats, graph, settings and API keys live on your machine. If you sign in with Google, your sessions, tests and graph are also kept in your own Google Drive, so they are the same on all your computers; keys and settings never leave the machine. See [Sync across computers](docs/getting-started.md#sync-across-computers). Learning records are plain files you can inspect. Cramsesh's browsing Chrome keeps its sign-in cookies in a profile in your computer's local app-data folder, outside the data folder.
- **External services.** Models run through your configured providers. Model requests send the context needed for the task; web lookups, background research, class-site browsing, dictation and the Desmos calculator tabs also contact external services. Local storage does not mean offline processing.
- **Inspectable behavior.** System prompts are visible and editable. The app is open source under the AGPL-3.0 license.

## Built on LearnHarness

Built on LearnHarness by Amos Blomqvist. Cramsesh is a fork of [LearnHarness](https://github.com/amosblomqvist/learnharness). Thank you to Amos and to the LearnHarness contributors for the teaching harness, the graph and the sessions this fork is built on. What Cramsesh changed is listed under [What Cramsesh adds](#what-cramsesh-adds).

## License

[AGPL-3.0](LICENSE). Cramsesh keeps the original's license, and changes to it are released under the same terms.
