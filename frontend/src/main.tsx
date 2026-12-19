import { createRoot } from "react-dom/client";
import { ErrorBoundary } from "react-error-boundary";
import { HashRouter } from "react-router";

import { App } from "./app";
import { applyAppearance } from "./lib/theme";
import { useSettings } from "./store/settings";

import "./styles.css";

async function bootstrap() {
  await useSettings.getState().load();
  applyAppearance(useSettings.getState().settings);

  createRoot(document.getElementById("root") as HTMLElement).render(
    <ErrorBoundary
      fallbackRender={({ resetErrorBoundary }) => (
        <div className="flex h-full flex-col items-center justify-center gap-3 p-8 text-center">
          <p className="text-ink text-lg font-medium">页面出现错误</p>
          <p className="text-ink-soft text-sm">可以尝试重新加载应用</p>
          <button
            type="button"
            className="bg-brand text-brand-ink mt-2 rounded-[var(--radius)] px-4 py-2 text-sm"
            onClick={() => {
              resetErrorBoundary();
              window.location.reload();
            }}
          >
            重新加载
          </button>
        </div>
      )}
    >
      <HashRouter>
        <App />
      </HashRouter>
    </ErrorBoundary>,
  );
}

void bootstrap();
