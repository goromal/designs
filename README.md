# designs

Software designs: Excalidraw diagrams, service specifications (for example
[msrs](https://github.com/goromal/msrs) services), and general architecture
notes.

**Browse the rendered designs: <https://andrewtorgesen.com/designs/>**

## Layout

Organize files in any folder structure. The site mirrors it and picks up
these file types anywhere outside `site/` and dot-directories:

| Extension | Shown as |
| --- | --- |
| `.excalidraw` | Interactive, pannable diagram (view mode), with a thumbnail in folder listings |
| `.md` | Rendered Markdown. Relative links to other files open them in the site; a folder's `README.md` appears under its listing |
| `.svg`, `.png`, `.jpg`, `.jpeg`, `.gif`, `.webp` | Image |
| `.drawio` | Embedded diagrams.net viewer |

Edit a diagram by opening its `.excalidraw` file at
[excalidraw.com](https://excalidraw.com) (or the VS Code Excalidraw
extension), then save the JSON back over the file.

## CI/CD

`.github/workflows/pages.yml` builds the site on every pull request and push.
The build fails if any `.excalidraw` file is not valid Excalidraw JSON. Pushes
to `master` deploy the result to GitHub Pages, so the site always shows
`master`.

## Local preview

```bash
cd site
nix shell nixpkgs#nodejs -c npm ci
nix shell nixpkgs#nodejs -c npm run dev    # http://localhost:5173
```

`site/scripts/collect.mjs` copies the design files into `site/public/` and
writes the manifest the viewer navigates by; `npm run dev` and
`npm run build` run it first. Re-run `npm run collect` after adding files
while the dev server is running.
