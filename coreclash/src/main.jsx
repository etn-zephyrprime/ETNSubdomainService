import React from "react";
import ReactDOM from "react-dom/client";
import "./styles.css";
import "./lib/wallet.jsx"; // side effect: createAppKit()
import App from "./App.jsx";

ReactDOM.createRoot(document.getElementById("root")).render(
  <React.StrictMode>
    <App />
  </React.StrictMode>
);
