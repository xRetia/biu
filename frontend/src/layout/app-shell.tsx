import { Outlet } from "react-router";

import { PlayerBar } from "@app/components/player-bar";
import { QueueDrawer } from "@app/components/queue-drawer";
import { Sidebar } from "@app/components/sidebar";
import { Titlebar } from "@app/components/titlebar";

export function AppShell() {
  return (
    <div className="flex h-full flex-col">
      <Titlebar />
      <div className="flex min-h-0 flex-1">
        <Sidebar />
        <main className="min-w-0 flex-1 overflow-y-auto">
          <Outlet />
        </main>
      </div>
      <PlayerBar />
      <QueueDrawer />
    </div>
  );
}
