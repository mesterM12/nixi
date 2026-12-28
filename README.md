<p align="center">
  <img src="docs/assets/banner.svg" alt="nixi — Capture what moves." width="1200" />
</p>

<p align="center">
  A local video and audio collector for your Mac.<br />
  Send a link from the web panel, Raycast or your terminal. Nixi takes it from there.
</p>

<p align="center">
  <a href="#get-started">Get started</a> ·
  <a href="#from-raycast">Raycast</a> ·
  <a href="#cli-and-agent-skill">CLI &amp; agent skill</a> ·
  <a href="#pick-your-deck">Themes</a> ·
  <a href="#made-to-play-on-your-mac">Formats</a> ·
  <a href="docs/DEVELOPMENT.md">Development</a>
</p>

![Nixi's Phosphor workspace, showing the capture composer and a collection of saved video and audio](docs/assets/workspace-phosphor.png)

_Phosphor, the default deck. Screenshots show the real interface with an isolated sample collection._

## Keep something worth coming back to

- **One link or a whole haul.** Capture individual videos, batches, playlists and multi-video posts. YouTube, Instagram, TikTok, Vimeo and other [yt-dlp-supported sites](https://github.com/yt-dlp/yt-dlp/blob/master/supportedsites.md) share one queue.
- **Video, audio, yours to keep.** Save a QuickTime-compatible MP4, keep the original, or extract MP3, M4A, Opus, FLAC or WAV audio. Choose a video resolution from 480p through 4K, or the best available.
- **One collection.** The web panel, Raycast and CLI share preferences, a download queue and history. The background service keeps downloading after you close them.
- **A place for every capture.** Folders use the local date and a daily index: `2026-11-10_001`, `2026-11-10_002`, and so on. Find a saved file, reveal it in Finder, or retry an interrupted download.
- **Bring your browser session.** Choose signed-in browser cookies when a site needs them, including Zen and Safari. Check access before capturing.

## Get started

You’ll need **macOS**, [mise](https://mise.jdx.dev/getting-started.html), and [Raycast](https://www.raycast.com/) if you want the keyboard workflow. Node, pnpm, yt-dlp, ffmpeg and the asset tools are declared in [`mise.toml`](mise.toml).

```sh
git clone git@github.com:mesterM12/nixi.git
cd nixi
mise trust
mise install
mise exec -- pnpm install --frozen-lockfile
mise exec -- pnpm run install:agent
```

Open **[127.0.0.1:43174](http://127.0.0.1:43174)**. Nixi starts at login and saves new captures in `~/Downloads/Nixi/` unless you choose another folder in Preferences. Keep the checkout in place while the service is installed.

**Your first capture:** paste a link, choose a format, then **Capture links**. Add several links at once for a batch; **More options** holds playlists, browser cookies and English subtitles. **Preview** reads one link before you commit it to the queue.

| In the web panel          | Shortcut  |
| ------------------------- | --------- |
| Focus the links field     | `⌘ K`     |
| Capture the entered links | `⌘ Enter` |

These are web-panel shortcuts. Raycast aliases and hotkeys are configured separately.

## From Raycast

From the project folder, import the local extension:

```sh
mise exec -- pnpm --dir raycast run dev
```

Once imported, the built commands remain available after you stop the development watcher.

| Command                 | What it does                                                                              | Search keyword |
| ----------------------- | ----------------------------------------------------------------------------------------- | -------------- |
| **Nixi: Capture**       | Type a link or start with your clipboard. Choose video, audio, batch or playlist options. | `nx`           |
| **Nixi: Quick Capture** | Queue clipboard links immediately with your saved defaults.                               | `nq`           |
| **Nixi: Extract Audio** | Go straight to audio capture from a link or the clipboard.                                | `na`           |
| **Nixi: Queue**         | Browse active captures and history, retry failures, and reveal saved files.               | `nqueue`       |
| **Nixi: Open Panel**    | Open the full web interface.                                                              | `nixi`         |

Capture a link and get back to what you were doing. Batch capture and playlists live inside **Capture**; history lives inside **Queue**. The keywords above are search terms, not assigned hotkeys. Set personal aliases and hotkeys in **Raycast Settings → Extensions**.

## CLI and agent skill

After [setup](#get-started), check the running service from the project folder:

```sh
pnpm --silent run cli status
node bin/nixi.mjs --help
```

The CLI connects only to `127.0.0.1`, on port `43174` by default. Set `NIXI_PORT` to match a different local service port, such as `43175` for development. If unset, the CLI also honors `GRABBY_PORT`.

To use `nixi` from any folder, link the executable. The last two lines also install the optional [Nixi skill](skills/nixi/SKILL.md) for agents that read `~/.agents/skills`.

```sh
mkdir -p ~/.local/bin
ln -s "$PWD/bin/nixi.mjs" ~/.local/bin/nixi
mkdir -p ~/.agents/skills
ln -s "$PWD/skills/nixi" ~/.agents/skills/nixi
```

Keep the checkout and its dependencies in place. Include `~/.local/bin` in your shell’s and agent’s `PATH`, and make sure Node.js 24 or newer is available outside the checkout.

For a standalone client package, run `pnpm run pack:cli`. It produces `nixi-cli-<version>.tgz` with the executable and the same skill, without the app or a second service. Install the tarball in another project with `pnpm add /path/to/nixi-cli-<version>.tgz` and run `pnpm exec nixi --help`. The skill is in `node_modules/nixi-cli/skills/nixi`.

### From link to saved file

Replace the example URL with your link and `ID` with an `id` from the capture response:

```sh
nixi preview 'https://example.com/video'
nixi capture 'https://example.com/video' --format mp3
nixi wait ID --timeout 300
```

`preview` reads metadata without queuing a download. `capture` returns `jobs` and a count of `skipped` duplicates. Run `wait` for each job to get its final status and saved `paths`. A timeout leaves the download running. Check `nixi job ID` or wait again instead of submitting another capture.

Use `nixi list --filter active` to see the queue and `nixi defaults` to see shared preferences. Capture flags apply only to that request. To change future captures, use `nixi defaults set`. See `nixi <command> --help` for options.

Except for help and version output, results go to stdout as one compact JSON object. Diagnostics go to stderr. Exit codes are `0` for success, `1` for runtime errors or an unsuccessful wait, and `2` for invalid usage. If a job fails or is cancelled, `wait` still prints the job JSON before exiting `1`. For failed jobs, `job` and `wait` include a best-effort `errorCategory` (`access`, `unavailable`, or `unknown`) instead of raw errors that may contain private links.

## Pick your deck

Pure-black canvases, soft signal colors and a little room to breathe. Switch decks in **Preferences → Visual deck**. Your choice is remembered in this browser; the logo, favicon, artwork and controls follow it.

**Phosphor** is the mint default shown above. Four more decks change the mood:

<table>
  <tr>
    <td width="50%"><img src="docs/assets/workspace-ultraviolet.png" alt="Nixi in Ultraviolet: orchid accents on pure black" /><br /><strong>Ultraviolet</strong> · Orchid after dark</td>
    <td width="50%"><img src="docs/assets/workspace-infrared.png" alt="Nixi in Infrared: coral accents on pure black" /><br /><strong>Infrared</strong> · A warmer signal</td>
  </tr>
  <tr>
    <td width="50%"><img src="docs/assets/workspace-amber.png" alt="Nixi in Amber: gold accents on pure black" /><br /><strong>Amber</strong> · Late-night gold</td>
    <td width="50%"><img src="docs/assets/workspace-daylight.png" alt="Nixi in Daylight: jade accents and pale mineral surfaces" /><br /><strong>Daylight</strong> · Jade in the light</td>
  </tr>
</table>

Raycast keeps its native interface colors and Nixi’s Phosphor icon. See the [identity and design notes](DESIGN.md) for the palette and original vector assets.

<details>
<summary>Preferences, up close</summary>

![Nixi's Phosphor preferences panel with theme, destination, format and browser-cookie controls](docs/assets/preferences.png)

</details>

<details>
<summary>The panel on a smaller screen</summary>

<img src="docs/assets/workspace-mobile.png" alt="Nixi's responsive Phosphor workspace on a narrow screen" width="393" />

</details>

## Made to play on your Mac

| Output                            | What you get                                                                                                                                                                        |
| --------------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Video · MP4**                   | H.264 video and AAC audio for native Mac playback. Compatible streams avoid recompression; other streams are converted before the capture is marked saved.                          |
| **Video · Original**              | The source file stays untouched. Nixi adds a playable `.mac.mp4` companion when its container, codecs or requested resolution need conversion. Open that companion in QuickTime.    |
| **MP3 / M4A / Opus / FLAC / WAV** | Audio extracted from the source. M4A, MP3 and WAV offer wider compatibility across macOS versions; Opus and FLAC were also verified with the native decoder on the development Mac. |

Video limits are **480p, 720p, 1080p, 1440p and 4K**, plus **Best available**. If a source has no lower-resolution stream, Nixi can resize the playable MP4. It keeps an Original source intact alongside any resized companion. Converting lossy audio to FLAC or WAV preserves the available sound; it cannot restore lost detail.

The automated format matrix checks real downloads and full decoding, including Apple’s native media framework on macOS. Playwright repeats the format cases through desktop and mobile layouts. See [testing and verification](docs/DEVELOPMENT.md#testing).

## A little help, when you need it

**Safari says “Operation not permitted”?** Use **Check cookie access** and follow its Full Disk Access guidance. **Zen user?** Pick Zen directly; Nixi uses its own Firefox-compatible profile. [Browser-cookie help →](docs/TROUBLESHOOTING.md#browser-cookies)

**An original won’t open in QuickTime?** Open its `.mac.mp4` companion, or choose **Video · MP4** for the next capture. [Playback and download help →](docs/TROUBLESHOOTING.md)

Site support follows the installed yt-dlp version. Some links need a valid login or have site, region or DRM restrictions. Updating yt-dlp can resolve extractor changes.

## Under the hood

**React + Next.js + shadcn/ui** for the panel. **Node + SQLite** for one local service. **yt-dlp + ffmpeg** for capture. **Effect 4** powers the CLI and scopes preview execution and cleanup. All media stays in your chosen download folder; the service listens on the Mac’s loopback address.

- [API reference](docs/API.md)
- [Development, architecture and tests](docs/DEVELOPMENT.md)
- [Testing handoff and Effect testing patterns](docs/TESTING-HANDOFF.md)
- [Troubleshooting, browser access and local data](docs/TROUBLESHOOTING.md)
- [Brand, themes and generated assets](DESIGN.md)
- [Reproduce these screenshots](docs/assets/README.md)

## Credits & license

Built on [yt-dlp](https://github.com/yt-dlp/yt-dlp) and [FFmpeg](https://ffmpeg.org/), with ideas from [ReClip](https://github.com/averygan/reclip) and Raycast’s [Video Downloader](https://github.com/raycast/extensions/tree/main/extensions/video-downloader). Nixi’s source and visual assets are independently implemented.

[MIT](LICENSE) · Capture what moves.
