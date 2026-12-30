# Chat assistant designs

Two clickable prototypes for adding a chat assistant to Lattice Maker. Nothing in the app itself has changed.

To try one, download its `prototype.html` and open it in a browser. There is nothing to install.

| | [Maximum](maximum/) | [Minimum](minimum/) |
|---|---|---|
| Idea | Full redesign: the shape stands on a build plate, with Chat and Manual beside it | The current page, starting with the chat |
| Keeps | The logos and all tile settings | The existing panels, toolbar, viewer and banner |
| Changes | The whole tool page | The page opens with one question. Settings move behind a button |

## Maximum

![The lattice builds layer by layer](maximum/screenshots/2-building.png)

## Minimum

![Chat beside the shape](minimum/screenshots/2-chat-and-shape.png)

## What is not real yet

- Lattices are sketches drawn in the browser, not output from the native engine, and they build faster than the real ones.
- Opened as a file, the chat only understands simple requests such as "thinner arms" or "make it stronger". No AI service is connected.
- Export and Help do nothing.
- Maximum opens only its built-in samples. Minimum also opens `.igs` files that contain a single surface.

## Source

The `source/` folders are for reference and have no build setup of their own.

- `maximum/source/`: plain HTML and JavaScript with three.js. The image files it names are the ones in `react_frontend/src/assets`.
- `minimum/source/`: written against `react_frontend/src`. `ToolPage.tsx` is a changed copy of the real page, and the files in `components/`, `lib/` and `starters/` are new. The files in `prototype-only/` stand in for the backend and the AI, and should not go into the app.
