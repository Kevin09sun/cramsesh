# Getting started

Download Cramsesh from [GitHub Releases](https://github.com/Kevin09sun/cramsesh/releases). For running from source, see [Development](development.md).

## Connect models

Open **Settings → Providers** and configure a connection:

- **Provider API keys:** use your own account and pay that provider's rates.
- **Subscription connections:** ChatGPT, GitHub Copilot, and Grok use their respective sign-in flows and account limits. They do not silently fall back to API-key billing.
- **[Claude Code](claude-code.md):** use a separately installed and authenticated CLI. Its own configuration controls routing and billing; this is not a subscription-only guarantee.
- **[Custom endpoint](custom-providers.md):** connect one OpenAI-compatible server, including a local model server. Cramsesh does not install or download models.

### Start free

No AI subscription? The setup screen's **Get a free key** opens Google AI Studio. Sign in with a Google account, create a Gemini API key (no card needed), and paste it into setup. Gemini models with a free tier show **Free** in the model pickers, and each slot marks a **Suggested** one: Gemini 3.6 Flash for Strong and Vision, Gemini 3.5 Flash-Lite for Cheap.

- Free use has per-minute and daily limits; Google shows yours in AI Studio. When a limit is hit or a model is overloaded, the tutor says so: wait a minute, try again the next day, or pick another model.
- On the free tier Google may have people read what you send and use it to improve its products. Don't include personal details. Turning on billing for the key stops that, and then Google's standard rates apply.
- Google's terms require Gemini API users to be 18 or older.
- Session and graph costs stay estimates at paid rates; free-tier use isn't charged.

Choose **Strong**, **Cheap**, and **Vision** models in Settings. There are no factory model selections. New sessions start with Strong; background roles use their assigned slots or role overrides. A model selected inside an existing session belongs to that session and does not change background-role choices.

Every conversation tutor — Teach (including the opening assessment), Practice and Test prep — can search the web and read a page inside its own reply when it is unsure of a fact or the answer may have changed. A **web search** switch under Settings → Agent turns this off without affecting background research. Optional web search supports Tavily, Brave, Exa, Firecrawl, and hosted Ollama search; configure a key for the engine you want to use under **Settings → Providers → Search**. Without a search key a tutor can still read a page it is given, and background research can still fetch known URLs; a PDF on the web goes through background research. Dictation has its own service key below.

## Start a session

Setup ends with a short welcome guide to the four modes (Teach, Practice, Test prep and AP), each with something to try. The **?** beside the logo at the top of the sidebar opens it again.

Choose **Teach** and describe what you want to understand. The agent probes your starting point, presents a plan, and teaches through explanations and checks. Reply naturally to accept or revise the plan.

Your plan stays in the bottom-right corner: the idea you are on, how far along you are, and a small map. Click it for the full plan, then click an idea to go back to where it was taught. In a Test prep or AP practice session with several topics, the card lists them instead. Shrink it with **–**; in a narrow window and on a phone it starts as a small button.

Stuck on something small? Choose **Ask** at the top, or select any text and choose **Ask about this**. A small chat opens beside the session, so your place and any open question stay as they are. It explains, but it won't give away the answer to a question you haven't answered yet. Your tutor sees what you asked with its next reply, and the questions are saved with the session.

Need a calculator? Choose **Calculator** at the top of any session, or press Alt+C. The **TI-84** tab looks and works like a TI-84 Plus CE, including graphs, tables, statistics, matrices, finance and programs, and needs no internet. **Desmos Graphing** and **Desmos Scientific** are Desmos's own calculators in the version College Board tests use; they need the internet. On a computer the window floats and you can drag it anywhere; on a phone it fills the screen with the problem on one line above it, and **Hide** goes back. The TI-84 keeps your work on that device. The tutor doesn't see the calculator.

Use the thinking fields to explain your reasoning, uncertainty, or reaction—not only your selected answer. You can type or dictate. Your confidence is self-reported, not an independent assessment.

Choose **Practice** for problems rather than a lesson. Start from selected graph material or describe material directly. Submit your thinking as you work; the model's committed solution is revealed when the problem concludes. Use **Next problem** when ready to continue.

Sessions are saved locally, including earlier messages when context is compacted. The [keyboard guide](keyboard.md) covers submission, focus, question controls, and cancellation.

## Dictation

1. Create a [Deepgram API key](https://console.deepgram.com/) with the **Member role or higher**, required for [short-lived token minting](https://developers.deepgram.com/reference/auth/tokens/grant).
2. Add it under **Settings → Providers → Dictation** and choose the language below the key. **Multilingual** supports automatic recognition and mixed-language speech.
3. Use the microphone or **Alt+M** to start and stop. Review the text before sending. **Esc cancellation discards the pending transcript**; stop normally to keep it.

Audio streams from your browser directly to Deepgram using a short-lived token. A `403 Insufficient permissions` error while obtaining that token can mean the key's role is insufficient.

## Use local files in a session

In the desktop app, use the paperclip's **Files** or **Folder** choice, or drag files/folders into the content area, to insert their local paths. Files supports any file type and multiple selections; Folder attaches one directory path, including an empty folder, without expanding or reading its contents. Newly picked or dropped known folders get a trailing directory separator so their Folder icon survives saved messages and reloads; files stay unchanged. Older unmarked paths are not retrospectively classified. The agent can then locate/read supported content on the machine running Cramsesh under the existing file-access guards; attaching a path does not grant permissions. This is **not an upload**: originals stay where they are. Ordinary browsers on the same computer cannot expose these local paths through the picker or drag-and-drop; you can paste a full path instead. On your phone or another device (see below), the paperclip opens that device's own picker and **uploads** each file (25 MB max) to the computer, then attaches the saved copy.

The teacher can show a local raster image or request an annotated visual based on it. Displayed/annotated pictures are saved as session-owned snapshots, so those saved results no longer depend on the original file. This does not snapshot every file attachment. Offline regression tests cover snapshot/payload behavior, not the quality of model-generated annotations.

File tools are read-only but have broad filesystem access under the server's user; they are not confined to a selected folder. The sensitive-path guard blocks known credential/private locations, not all sensitive content. Review what you make available: file content read by an agent may be sent to its configured model provider. See [file-access boundaries](architecture.md#file-access-and-external-services).

## Extract into the graph

For lessons, attach material to a session instead. Use the graph's **Extract files… → Files** or **Folder** picker for Markdown, plain text, or PDFs. This is a separate import flow, not the session's path attachments. Each supported file is uploaded for processing; folders organize imported sources.

- Files are limited to **25 MiB each**. Imports queue independently, with up to three files in flight.
- PDF conversion is local text extraction, not OCR. Image-only pages are skipped and counted; scanner text can be inaccurate. Check the import's notices.
- Imported text then goes through model-based proposition/chain extraction. Local PDF conversion does not make the whole import offline.
- Completed chunks survive later failures. Retry is explicit and reprocesses the file; unchanged content is not automatically skipped. The file queue does not survive a page reload.

The graph stores propositions and reasoning chains with source provenance, **not mastery scores**. A proposition's presence is not proof that you understood or retained it. Automatic session extraction can be disabled independently of graph rendering.

## Sync across computers

Sign in with Google under **Settings → General → Sync across computers** on each computer. On Google's page, tick the box that lets Cramsesh use its own folder in your Google Drive. Your sessions, tests, AP courses and knowledge map are then the same on all of them.

- Changes are sent a few seconds after you make them. While Cramsesh is open it looks for changes from your other computers every minute.
- Every computer keeps a full copy, so you can study offline. Changes are sent when you are back online.
- If the same session went on in two places at once, both are kept; the second is titled "(other computer)".
- AI connections, settings, uploaded files, downloaded AP papers and class-site sign-ins stay on each computer.
- Signing out stops syncing. Nothing is deleted, on the computer or in your Drive.

Cramsesh can open only its own hidden folder, never your other files. To remove that copy, open Google Drive on the web, then **Settings → Manage apps → Cramsesh → Options → Delete hidden app data**.

## Use Cramsesh on your phone

Your phone can open the Cramsesh running on your computer through [Tailscale](https://tailscale.com/download), with nothing else to install on the phone. You see the same sessions, settings, and models.

1. Install Tailscale on the computer and the phone, and sign in to the same account on both.
2. In Cramsesh on the computer, turn on **Settings → General → Use on your phone**. It shows your link, which stays the same: `https://<computer-name>.<tailnet>.ts.net:8443`.
3. On the phone, connect Tailscale and open the link. In Safari you can use **Share → Add to Home Screen**.

The link works while the computer is awake and Cramsesh is running. While the setting is on, closing the window keeps Cramsesh running: on Windows and Linux an icon by the clock opens the window again or quits. Quitting stops the link until you next open Cramsesh. Only devices signed in to your Tailscale account can open it; other sites open on the phone cannot use it. If Tailscale asks you to turn on HTTPS sharing for your account, the setting links to that page.

From the phone you cannot sign in to ChatGPT or subscriptions, or choose folders; do those on the computer. Uploaded files are saved on the computer under `%LOCALAPPDATA%\Cramsesh\uploads` on Windows (next to the browser profile on other systems).

## Data, privacy, and usage

Chats, graph records, settings, and credentials live on your machine. If you turn on [sync](#sync-across-computers), sessions, tests, AP courses and graph records are also stored in your own Google Drive. Packaged desktop data normally lives under:

| OS | Learning-data folder |
| --- | --- |
| macOS | `~/Library/Application Support/Cramsesh/data` |
| Windows | `%APPDATA%\Cramsesh\data` |
| Linux | `$XDG_CONFIG_HOME/Cramsesh/data`, or `~/.config/Cramsesh/data` |

An existing LearnHarness desktop profile keeps its old folder: Cramsesh reuses that folder as-is rather than moving or copying data.

API-key files sit beside `data`, not inside it. They are plaintext with restrictive file permissions, not an encrypted vault. Keep complete profiles private; do not share credential files or raw debug captures in bug reports.

**Google account data.** Only if you sign in with Google for sync, Cramsesh reads your account's email address, to show which account is in use, and stores your learning records in its own hidden folder in your Google Drive. It cannot see your other files. The app talks to Google directly from your computer: the makers of Cramsesh never receive your sign-in, your email address or your records, and nothing is sold, shared or used for advertising. The sign-in is kept on your computer until you sign out. Records stay in your Drive until you [delete them](#sync-across-computers).

**Local storage does not mean local-only processing.** Configured models, subscription/CLI services, web research, and dictation can receive content. A local custom model is a separate setup choice, not an offline guarantee for other enabled services.

Click the context/cost row beneath the composer for Session stats. Dollar figures estimate known API costs; subscription, CLI, and custom-endpoint usage are not treated as free. See [context, caching, and costs](compaction-accounting.md) for the details.

Packaged apps support updates under **Settings → General**. Development builds do not run the updater. Report problems through [GitHub Issues](https://github.com/Kevin09sun/cramsesh/issues), with reproduction steps and the app/OS version rather than private learning records or keys.
