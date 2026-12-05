import { useEffect, useMemo, useRef, useState } from "react";
import { Excalidraw, exportToSvg } from "@excalidraw/excalidraw";
import { Marked } from "marked";

const fileUrl = (path) => `files/${path.split("/").map(encodeURIComponent).join("/")}`;
const routeHref = (path) => `#/${path.split("/").map(encodeURIComponent).join("/")}`;
const baseName = (path) => path.split("/").pop();
const dirName = (path) => path.split("/").slice(0, -1).join("/");

function readRoute() {
  return decodeURIComponent(window.location.hash.replace(/^#\/?/, "")).replace(/\/+$/, "");
}

function useRoute() {
  const [route, setRoute] = useState(readRoute);
  useEffect(() => {
    const onHash = () => setRoute(readRoute());
    window.addEventListener("hashchange", onHash);
    return () => window.removeEventListener("hashchange", onHash);
  }, []);
  return route;
}

function useTheme() {
  const media = window.matchMedia("(prefers-color-scheme: dark)");
  const stored = () => {
    try {
      return localStorage.getItem("designs-theme");
    } catch {
      return null;
    }
  };
  const [theme, setTheme] = useState(() => stored() || (media.matches ? "dark" : "light"));
  useEffect(() => {
    document.documentElement.dataset.theme = theme;
  }, [theme]);
  const toggle = () => {
    const next = theme === "dark" ? "light" : "dark";
    try {
      localStorage.setItem("designs-theme", next);
    } catch {
      // Theme just won't persist.
    }
    setTheme(next);
  };
  return [theme, toggle];
}

// Folder tree: { name, path, dirs: Map<name, node>, files: [entry] }.
function buildTree(files) {
  const root = { name: "", path: "", dirs: new Map(), files: [] };
  const dirs = new Map([["", root]]);
  for (const f of files) {
    let node = root;
    const parts = f.path.split("/");
    for (const part of parts.slice(0, -1)) {
      if (!node.dirs.has(part)) {
        const path = node.path ? `${node.path}/${part}` : part;
        const child = { name: part, path, dirs: new Map(), files: [] };
        node.dirs.set(part, child);
        dirs.set(path, child);
      }
      node = node.dirs.get(part);
    }
    node.files.push(f);
  }
  return { root, dirs };
}

const KIND_ORDER = { excalidraw: 0, drawio: 1, image: 2, markdown: 3 };
const sortFiles = (files) =>
  [...files].sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.path.localeCompare(b.path));
const isReadme = (f) => baseName(f.path).toLowerCase() === "readme.md";

function useFetched(path, as) {
  const [state, setState] = useState({ path: null });
  useEffect(() => {
    let live = true;
    fetch(fileUrl(path))
      .then((r) => {
        if (!r.ok) throw new Error(`${r.status} ${r.statusText}`);
        return as === "json" ? r.json() : r.text();
      })
      .then((data) => live && setState({ path, data }))
      .catch((error) => live && setState({ path, error: String(error) }));
    return () => {
      live = false;
    };
  }, [path, as]);
  return state.path === path ? state : { path, loading: true };
}

export default function App() {
  const [manifest, setManifest] = useState(null);
  const [error, setError] = useState(null);
  const [query, setQuery] = useState("");
  const [navOpen, setNavOpen] = useState(false);
  const [theme, toggleTheme] = useTheme();
  const route = useRoute();

  useEffect(() => {
    fetch("manifest.json")
      .then((r) => r.json())
      .then(setManifest)
      .catch((e) => setError(String(e)));
  }, []);

  const tree = useMemo(() => manifest && buildTree(manifest.files), [manifest]);
  useEffect(() => setNavOpen(false), [route]);

  if (error) return <div className="message">Could not load manifest: {error}</div>;
  if (!tree) return <div className="message">Loading…</div>;

  const file = manifest.files.find((f) => f.path === route);
  const dir = file ? null : tree.dirs.get(route);

  return (
    <div className={`app ${navOpen ? "nav-open" : ""}`}>
      <header className="topbar">
        <button className="icon-btn nav-toggle" onClick={() => setNavOpen(!navOpen)} aria-label="Toggle navigation">
          ☰
        </button>
        <a className="brand" href="#/">
          Designs
        </a>
        <Breadcrumbs path={route} />
        <div className="spacer" />
        <button className="icon-btn" onClick={toggleTheme} aria-label="Toggle theme" title="Toggle theme">
          {theme === "dark" ? "☀" : "☾"}
        </button>
      </header>
      <aside className="sidebar">
        <input
          className="search"
          type="search"
          placeholder="Filter designs…"
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <nav>
          {query ? (
            <SearchResults files={manifest.files} query={query} route={route} />
          ) : (
            <TreeDir node={tree.root} route={route} depth={0} />
          )}
        </nav>
        <footer className="sidebar-footer">
          <a href={`https://github.com/${manifest.repo}`}>{manifest.repo}</a>
          {manifest.commit && (
            <>
              {" @ "}
              <a href={`https://github.com/${manifest.repo}/commit/${manifest.commit}`}>
                {manifest.commit.slice(0, 7)}
              </a>
            </>
          )}
        </footer>
      </aside>
      <main className="content">
        {file ? (
          <FileView file={file} manifest={manifest} tree={tree} theme={theme} />
        ) : dir ? (
          <DirView node={dir} manifest={manifest} tree={tree} theme={theme} />
        ) : (
          <div className="message">
            Nothing at <code>{route}</code>. <a href="#/">Back to all designs</a>
          </div>
        )}
      </main>
    </div>
  );
}

function Breadcrumbs({ path }) {
  if (!path) return null;
  const parts = path.split("/");
  return (
    <div className="crumbs">
      {parts.map((part, i) => {
        const sub = parts.slice(0, i + 1).join("/");
        return (
          <span key={sub}>
            <span className="sep">/</span>
            {i === parts.length - 1 ? <span>{part}</span> : <a href={routeHref(sub)}>{part}</a>}
          </span>
        );
      })}
    </div>
  );
}

function TreeDir({ node, route, depth }) {
  const onPath = route === node.path || route.startsWith(`${node.path}/`);
  const [open, setOpen] = useState(depth === 0 || onPath);
  useEffect(() => {
    if (onPath) setOpen(true);
  }, [onPath]);
  const children = (
    <ul>
      {[...node.dirs.values()].map((d) => (
        <li key={d.path}>
          <TreeDir node={d} route={route} depth={depth + 1} />
        </li>
      ))}
      {sortFiles(node.files).map((f) => (
        <li key={f.path}>
          <a className={`tree-file kind-${f.kind} ${route === f.path ? "active" : ""}`} href={routeHref(f.path)}>
            {baseName(f.path)}
          </a>
        </li>
      ))}
    </ul>
  );
  if (depth === 0) return children;
  return (
    <>
      <div className={`tree-dir ${route === node.path ? "active" : ""}`}>
        <button className="caret" onClick={() => setOpen(!open)} aria-label={open ? "Collapse" : "Expand"}>
          {open ? "▾" : "▸"}
        </button>
        <a href={routeHref(node.path)}>{node.name}</a>
      </div>
      {open && children}
    </>
  );
}

function SearchResults({ files, query, route }) {
  const q = query.toLowerCase();
  const hits = files.filter((f) => f.path.toLowerCase().includes(q));
  if (!hits.length) return <div className="muted pad">No matches</div>;
  return (
    <ul>
      {hits.map((f) => (
        <li key={f.path}>
          <a className={`tree-file kind-${f.kind} ${route === f.path ? "active" : ""}`} href={routeHref(f.path)}>
            {f.path}
          </a>
        </li>
      ))}
    </ul>
  );
}

function countFiles(node) {
  let n = node.files.length;
  for (const d of node.dirs.values()) n += countFiles(d);
  return n;
}

function DirView({ node, manifest, tree, theme }) {
  const readme = node.files.find(isReadme);
  const files = sortFiles(node.files.filter((f) => f !== readme));
  return (
    <div className="dir-view">
      <h1>{node.path ? node.name : "Designs"}</h1>
      {!node.path && (
        <p className="muted">
          {manifest.files.length} files from <a href={`https://github.com/${manifest.repo}`}>{manifest.repo}</a>{" "}
          ({manifest.branch}), built {new Date(manifest.generated).toLocaleString()}.
        </p>
      )}
      <div className="grid">
        {[...node.dirs.values()].map((d) => (
          <a key={d.path} className="card folder" href={routeHref(d.path)}>
            <div className="thumb folder-thumb">📁</div>
            <div className="card-title">{d.name}/</div>
            <div className="card-meta">{countFiles(d)} files</div>
          </a>
        ))}
        {files.map((f) => (
          <a key={f.path} className="card" href={routeHref(f.path)}>
            <Thumbnail file={f} theme={theme} />
            <div className="card-title">{baseName(f.path)}</div>
            <div className="card-meta">{f.kind}</div>
          </a>
        ))}
      </div>
      {readme && (
        <section className="readme">
          <MarkdownView file={readme} manifest={manifest} tree={tree} />
        </section>
      )}
    </div>
  );
}

function Thumbnail({ file, theme }) {
  if (file.kind === "image") {
    return (
      <div className="thumb">
        <img src={fileUrl(file.path)} alt="" loading="lazy" />
      </div>
    );
  }
  if (file.kind === "excalidraw") return <ExcalidrawThumb file={file} theme={theme} />;
  return <div className="thumb glyph">{file.kind === "markdown" ? "📄" : "🧩"}</div>;
}

function ExcalidrawThumb({ file, theme }) {
  const ref = useRef(null);
  const [visible, setVisible] = useState(false);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    const observer = new IntersectionObserver(([entry]) => entry.isIntersecting && setVisible(true), {
      rootMargin: "200px",
    });
    observer.observe(ref.current);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (!visible) return;
    let live = true;
    fetch(fileUrl(file.path))
      .then((r) => r.json())
      .then((data) =>
        exportToSvg({
          elements: data.elements.filter((e) => !e.isDeleted),
          appState: { ...data.appState, exportBackground: false, exportWithDarkMode: theme === "dark" },
          files: data.files || {},
          exportPadding: 10,
        }),
      )
      .then((svg) => {
        if (!live || !ref.current) return;
        svg.removeAttribute("width");
        svg.removeAttribute("height");
        ref.current.replaceChildren(svg);
      })
      .catch(() => live && setFailed(true));
    return () => {
      live = false;
    };
  }, [visible, file.path, theme]);
  return <div className="thumb" ref={ref}>{failed && <span className="glyph">⚠</span>}</div>;
}

function FileView({ file, manifest, tree, theme }) {
  const blob = `https://github.com/${manifest.repo}/blob/${manifest.branch}/${file.path}`;
  return (
    <div className={`file-view kind-${file.kind}`}>
      <div className="file-bar">
        <h1>{baseName(file.path)}</h1>
        <div className="spacer" />
        <a className="btn" href={blob}>
          Source
        </a>
        <a className="btn" href={`https://github.com/${manifest.repo}/commits/${manifest.branch}/${file.path}`}>
          History
        </a>
        <a className="btn" href={fileUrl(file.path)} download={baseName(file.path)}>
          Download
        </a>
      </div>
      <div className="file-body">
        {file.kind === "excalidraw" && <ExcalidrawView key={file.path} file={file} theme={theme} />}
        {file.kind === "markdown" && (
          <article className="markdown-page">
            <MarkdownView file={file} manifest={manifest} tree={tree} />
          </article>
        )}
        {file.kind === "image" && (
          <div className="image-view">
            <img src={fileUrl(file.path)} alt={file.path} />
          </div>
        )}
        {file.kind === "drawio" && <DrawioView file={file} />}
      </div>
    </div>
  );
}

function ExcalidrawView({ file, theme }) {
  const { data, error, loading } = useFetched(file.path, "json");
  if (loading) return <div className="message">Loading…</div>;
  if (error) return <div className="message">Could not load {file.path}: {error}</div>;
  return (
    <div className="excalidraw-host">
      <Excalidraw
        excalidrawAPI={(api) =>
          // Fit the whole drawing to the viewport once the scene has loaded.
          requestAnimationFrame(() =>
            api.scrollToContent(api.getSceneElements(), { fitToViewport: true, viewportZoomFactor: 0.95 }),
          )
        }
        initialData={{
          elements: data.elements,
          appState: { ...data.appState, viewModeEnabled: true },
          files: data.files,
          scrollToContent: true,
        }}
        viewModeEnabled
        theme={theme}
        name={baseName(file.path)}
        UIOptions={{
          canvasActions: {
            changeViewBackgroundColor: false,
            clearCanvas: false,
            loadScene: false,
            saveToActiveFile: false,
            toggleTheme: false,
            saveAsImage: true,
            export: false,
          },
        }}
      />
    </div>
  );
}

function DrawioView({ file }) {
  const absolute = new URL(fileUrl(file.path), document.baseURI).href;
  const viewer = `https://viewer.diagrams.net/?lightbox=1&nav=1&layers=1#U${encodeURIComponent(absolute)}`;
  return <iframe className="drawio-frame" title={file.path} src={viewer} />;
}

// Resolves a relative link in a markdown file against that file's folder.
function resolveRelative(fromDir, href) {
  if (/^[a-z][a-z0-9+.-]*:/i.test(href) || href.startsWith("//") || href.startsWith("#")) return null;
  const [pathPart] = href.split(/[?#]/);
  if (!pathPart) return null;
  const resolved = new URL(pathPart, `https://x/${fromDir ? `${fromDir}/` : ""}`).pathname;
  return decodeURIComponent(resolved.replace(/^\/+/, "").replace(/\/+$/, ""));
}

function MarkdownView({ file, manifest, tree }) {
  const { data, error, loading } = useFetched(file.path, "text");
  const html = useMemo(() => {
    if (data == null) return "";
    const fromDir = dirName(file.path);
    const known = new Set(manifest.files.map((f) => f.path));
    const marked = new Marked({
      gfm: true,
      walkTokens(token) {
        if (token.type !== "link" && token.type !== "image") return;
        // The hash holds the route, so in-page anchors would navigate away.
        if (token.href.startsWith("#")) token.href = routeHref(file.path);
        const target = resolveRelative(fromDir, token.href);
        if (target == null) return;
        if (token.type === "image") token.href = fileUrl(target);
        else if (known.has(target) || tree.dirs.has(target)) token.href = routeHref(target);
        else token.href = `https://github.com/${manifest.repo}/blob/${manifest.branch}/${target}`;
      },
    });
    return marked.parse(data);
  }, [data, file.path, manifest, tree]);
  if (loading) return <div className="muted">Loading…</div>;
  if (error) return <div className="message">Could not load {file.path}: {error}</div>;
  return <div className="markdown" dangerouslySetInnerHTML={{ __html: html }} />;
}
