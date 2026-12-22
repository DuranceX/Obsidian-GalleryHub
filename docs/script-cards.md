# Script cards

English | [中文](script-cards_CN.md)

Script cards put scripts from `{data folder}/scripts/` (default `GalleryHub/scripts/`) on the canvas. A card renders a form from the inputs the script declares in its header. The play button in the card's top-right corner runs the script, and you can stop it at any time. Images and videos the script produces can be placed straight onto the canvas.

Scripts run only in the desktop app with a vault on the local file system. On mobile the card and its form are visible, but the run button is disabled.

## Usage

- **Add**: click the terminal icon in the canvas toolbar, or right-click empty canvas → "Add script card", then pick a script.
- **Run / stop**: the round button in the card's top-right corner. While running it turns into a red stop button, a rotating light runs along the card border, and a progress bar and live output appear below the form.
- **Stopping**: the whole process group gets SIGTERM, then SIGKILL if it is still alive after 3 seconds, so child processes the script started (ffmpeg, for example) end too. On Windows this uses `taskkill /T /F`.
- **Context menu**: change script, reload script, copy output, clear output, fit height to content, delete. Deleting a running card stops its process first.
- **Input values**: saved with the card in `gallery.json`, so they are still there the next time you open the board.
- **Run state**: kept in plugin memory. Switching boards or redrawing the card does not interrupt a run. Closing Obsidian or disabling the plugin stops every running script.
- **Auto reload**: when a file in the scripts folder is created, modified, renamed or deleted, the cards that use it re-read its header.

## Scripts folder

- Every file under `scripts/` is scanned, including subfolders.
- Files and folders whose names start with `.` or `_` are skipped, and so is `node_modules`. Put shared code in a folder such as `_lib/`.
- Only files with a `/// galleryhub` header appear in the script picker. Files with a malformed header are listed too, with the error shown.

## Header

The header is a block of YAML inside comments at the top of the script, in the same shape as Python's [PEP 723](https://peps.python.org/pep-0723/) (`# /// script`):

```
<comment> /// galleryhub
<comment> YAML…
<comment> ///
```

- The comment prefix can be `#`, `//`, `--`, `;`, `::`, `REM` or `'`. Every line inside the block must start with the same prefix.
- One space after the prefix is removed. The remaining indentation is parsed as YAML.

### Top-level fields

| Field | Required | Description |
|---|---|---|
| `name` | no | Card title. Defaults to the file name |
| `description` | no | Text shown above the form |
| `runner` | no | Interpreter command, as a string `"python3 -X utf8"` (quote paths that contain spaces) or a list `[deno, run, -A]`. Defaults to a command chosen by file extension, see below |
| `inputs` | no | List of inputs. Defaults to none |

Default runner by extension:

| Extension | Runner |
|---|---|
| `.py` | `python3` (`python` on Windows) |
| `.js` `.mjs` `.cjs` | `node` |
| `.ts` | `npx tsx` |
| `.sh` `.bash` / `.zsh` | `bash` / `zsh` |
| `.rb` / `.pl` | `ruby` / `perl` |
| `.ps1` | `powershell -ExecutionPolicy Bypass -File` |
| `.bat` `.cmd` | `cmd /c` |
| anything else | The script file itself is executed (it needs execute permission and a shebang) |

On macOS, Obsidian launched from the Dock has a short PATH. The plugin adds `/opt/homebrew/bin`, `/usr/local/bin`, `~/.local/bin` and `~/.cargo/bin`. For conda, pyenv or a virtual environment, set `runner` to the interpreter's absolute path (`~` is not expanded).

### Input fields

| Field | Applies to | Description |
|---|---|---|
| `id` | all, required | Starts with a letter and contains only letters, digits, `_` and `-`. Must be unique within the script. Also used as the command-line flag name |
| `type` | all | See the table below. Defaults to `text` |
| `label` | all | Display name. Defaults to `id` |
| `description` | all | Grey help text under the field |
| `placeholder` | text, textarea, number, file, folder | Placeholder text |
| `required` | all | When `true`, the script cannot run while the field is empty |
| `default` | all | Default value. Use a list for checkbox and multi-select file |
| `options` | select, radio, checkbox (required) | List of options. Each item is a string or `{value, label}` |
| `min` `max` `step` | number | Allowed range, checked before running |
| `min` `max` | multi-select file, folder | Allowed number of entries, checked before running |
| `extensions` | file | Allowed extensions, e.g. `[mp4, mov]` (with or without the dot, case-insensitive), checked before running |
| `multiple` | file, folder | When `true`, several entries can be selected |
| `assist` | text, textarea | Shows an AI button beside the label. See [AI assist](#ai-assist) |

### Input types

| type | Control | Value passed to the script |
|---|---|---|
| `text` | Single-line text box | string |
| `textarea` | Multi-line text box | string |
| `number` | Number box | number |
| `select` | Dropdown | value of the selected option |
| `radio` | Radio group | value of the selected option |
| `checkbox` | Checkbox group | list of values |
| `toggle` | Switch | boolean |
| `file` | Path box + system file picker | absolute path (a list when `multiple`) |
| `folder` | Path box + system folder picker | absolute path (a list when `multiple`) |

The file and folder pickers only record a path. Nothing is copied into the vault. You can also type a path into the box: relative paths are resolved against the vault root and converted to absolute paths before the script runs.

A multi-select file or folder input is shown as a list:

- Each entry is numbered, and images show a thumbnail. The list order is the order the script receives, and you can drag entries to reorder them.
- Add entries with "Add files…", by dragging them in from Finder or Explorer, or by typing a path in the box below and pressing Enter.
- Files that don't match `extensions`, and files dropped onto a folder list, are skipped with a count of how many.
- When `max` is set, the label shows "selected / max", and no more entries can be added once the limit is reached.

### AI assist

Add `assist` to a `text` or `textarea` input to show an AI button beside its label. It opens a panel where the user can ask the AI to write or adjust the text in that box.

```yaml
- id: prompt
  type: textarea
  label: Prompt
  assist:
    guide: _lib/prompt-guide.md
    context: [refs, notes]
```

| Key | Description |
|---|---|
| `guide` | Optional. A writing guide, as a path relative to the scripts folder (it cannot point outside it). The whole file is given to the AI. Files and folders starting with `_` are not listed as scripts, so `_lib/` is a good place for guides |
| `context` | Optional. Ids of other inputs to hand to the AI. Text-like inputs are passed as text. Image files in file inputs (png, jpg, jpeg, webp, gif) are attached as reference images, numbered in list order |

`assist: true` enables the button with no guide and no context.

How it works:

- The plugin calls the model API set under **AI assist** in the plugin settings. It supports three API formats: Anthropic Messages, OpenAI Responses and OpenAI Chat Completions. Set the base URL (empty means the official endpoint), the API key and the model there. **Fetch models** loads the model list into a dropdown; if fetching fails, type the model id. **Test connection** sends a short message to the selected model.
- The API key is kept in Obsidian's secret storage (Obsidian 1.11.4 or later), not in the plugin's `data.json`, so it does not sync with the vault.
- The writing guide goes into the system prompt. Reference images are attached to the message in order, each labeled with its number. Images whose long edge is over 2048 px, or files over 4.5 MB, are scaled down and sent as JPEG.
- Turn on **Streaming requests** for services that only offer the streaming API. The plugin waits for the whole stream and then shows the reply at once, the same as without streaming.
- A request times out after 3 minutes. **Cancel** only discards the result: the request still finishes on the service and is billed.
- The panel offers quick actions and a free-form instruction. The suggestion is shown next to the current text and can be edited before use. **Replace** overwrites the box, **Append** adds it after the current text, and **Retry** asks again. After replacing or appending, **Undo** appears beside the button to restore the previous text.
- Desktop only. The text and the reference images are sent to the service you configure, so choose one you trust with them.

## Reading inputs in the script

Inputs are passed both ways; use whichever is convenient.

**Command-line arguments**, ready for argparse:

- Single value: `--id value`
- Lists (checkbox, multi-select file): `--id` repeated once per value, matching argparse `action="append"`
- toggle: `--id` alone when on, nothing when off, matching `action="store_true"`
- Empty values are not passed

**Environment variables**:

| Variable | Content |
|---|---|
| `GHUB_INPUTS` | All input values as a JSON object |
| `GHUB_IN_<ID>` | One input value. The id is uppercased and `-` becomes `_`. Lists are JSON arrays |
| `GHUB_VAULT` | Absolute path of the vault root |
| `GHUB_DATA_DIR` | Absolute path of the data folder |
| `GHUB_SCRIPTS_DIR` | Absolute path of the scripts folder |
| `GHUB_SCRIPT` | Absolute path of the running script |
| `GHUB_BOARD_ID` | Id of the board the card is on |

The working directory is the script's folder. The plugin also sets `PYTHONUNBUFFERED=1` and `PYTHONIOENCODING=utf-8`, so Python output shows up immediately and non-ASCII text is not garbled.

## Output and progress

- stdout and stderr appear line by line in the card's output area, with stderr in red. The card shows the last 200 lines; "Copy output" copies the last 500 lines kept in memory.
- For lines rewritten with `\r` (tqdm and similar progress bars), only the last segment is kept, so they don't flood the output.
- A line `::progress:: <0-100> [text]` updates the card's progress bar and is not shown in the output. If the script never reports progress, an indeterminate bar is shown while it runs.
- Exit code 0 shows "Done", any other code shows "Failed" with the code, and a manual stop shows "Stopped".

## Placing results on the canvas

Print a line `::output:: <path>` and the plugin imports that file into the library and places it to the right of the script card. The line itself is not shown; the output area shows "→ Added to board: name" instead.

```python
print(f"::output:: {out_path}", flush=True)
```

After `::output::` you can also print a JSON object to attach metadata. The fields map to the detail panel:

```python
import json
print("::output:: " + json.dumps({
    "path": out_path,
    "title": "Two cats playing",
    "tags": ["mv", "h3"],
    "rating": 4,
    "note": "Shot 7",
    "source": "MiniMax-H3",
    "gen": {"prompt": "...", "model": "MiniMax-H3", "seed": 42, "steps": 50, "resolution": "768p"},
}), flush=True)
```

| Field | Description |
|---|---|
| `path` | Required. Absolute path, or a path relative to the script's folder |
| `title` `note` `source` | The item's title, note and source |
| `tags` | Tags added to the item |
| `rating` | 0–5 stars |
| `gen` | Generation metadata. `prompt` `negativePrompt` `model` `seed` `steps` `cfg` `sampler` `size` fill the fields of the same name in the detail panel; any other key goes into extra parameters |

Import rules:

- **Images, videos and audio outside the vault** are copied into the root of `assets/`, the same as a drag-and-drop import, and follow the "Keep original file names on import" setting. The original can be deleted once the copy is done.
- **Files inside the vault** are registered in place, without copying. A file that is already in the library is not registered again; it is placed on the current board and the metadata is applied to the existing item.
- **Other formats** (pdf, psd, …) become link cards pointing at the path.
- **A missing file or invalid JSON** shows the reason in red in the output area, and the script keeps running.

Layout rules:

- The first result goes to the right of the script card. Results from one run stack top to bottom, and wrap into a new column on the right when a column is full.
- Each run starts a new column and avoids cards already on the board, so it does not cover earlier results.
- After the script process exits, the card shows "Done" only once the last result has been imported. The card footer shows how many files were added.
- The same file is copied again on every run. To avoid duplicates, write a new file name each time.

## Example

`GalleryHub/scripts/upscale.py`:

```python
#!/usr/bin/env python3
# /// galleryhub
# name: Video upscale
# description: Upscale a video with Real-ESRGAN and put the result on the board
# runner: /opt/miniconda3/envs/sr/bin/python
# inputs:
#   - id: src
#     type: file
#     label: Source video
#     required: true
#     extensions: [mp4, mov, webm]
#   - id: out-dir
#     type: folder
#     label: Output folder
#     description: Leave empty to write next to the source video
#   - id: scale
#     type: select
#     label: Target resolution
#     options:
#       - {value: "1080", label: 1080p}
#       - {value: "1440", label: 2K}
#       - {value: "2160", label: 4K}
#     default: "1080"
#   - id: model
#     type: radio
#     label: Model
#     options: [animevideov3, x4plus]
#   - id: crf
#     type: number
#     label: Quality (CRF)
#     min: 0
#     max: 51
#     default: 16
#   - id: keep
#     type: checkbox
#     label: Keep
#     options: [audio, subtitles, metadata]
#     default: [audio]
#   - id: dry-run
#     type: toggle
#     label: Print the commands without running them
# ///
import argparse, json, os

p = argparse.ArgumentParser()
p.add_argument("--src", required=True)
p.add_argument("--out-dir")
p.add_argument("--scale", default="1080")
p.add_argument("--model", default="animevideov3")
p.add_argument("--crf", type=int, default=16)
p.add_argument("--keep", action="append", default=[])
p.add_argument("--dry-run", action="store_true")
a = p.parse_args()

out_dir = a.out_dir or os.path.dirname(a.src)
stem = os.path.splitext(os.path.basename(a.src))[0]
out_path = os.path.join(out_dir, f"{stem}_{a.scale}p.mp4")

total = 120
for i in range(total):
    # ... process frame i ...
    print(f"::progress:: {(i + 1) * 100 / total:.0f} frame {i + 1}/{total}", flush=True)

# Put the result on the board and record how it was made
print("::output:: " + json.dumps({
    "path": out_path,
    "title": f"{stem} {a.scale}p",
    "gen": {"model": f"Real-ESRGAN {a.model}", "crf": a.crf},
}), flush=True)
```

A minimal shell script:

```bash
# /// galleryhub
# name: Print board id
# ///
echo "Current board: $GHUB_BOARD_ID"
```

## Security

Scripts run with your user's permissions and can read and write any file on your machine. Only keep scripts you wrote or have reviewed. If you got a vault from someone else or from a synced drive, check its `scripts/` folder before running anything in it.
