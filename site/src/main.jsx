import { createRoot } from "react-dom/client";
import "@excalidraw/excalidraw/index.css";
import "./style.css";
import App from "./App.jsx";

window.EXCALIDRAW_ASSET_PATH = new URL("excalidraw-assets/", document.baseURI).href;

createRoot(document.getElementById("root")).render(<App />);
