import { useNavigate } from "react-router";

import { RiErrorWarningLine, RiMusic2Line } from "@remixicon/react";

import { Button } from "@app/components/ui/button";
import { EmptyState } from "@app/components/ui/feedback";

export function NotFoundPage() {
  const navigate = useNavigate();

  return (
    <EmptyState
      className="h-full"
      icon={<RiErrorWarningLine size={24} />}
      title="页面不存在"
      description="这个页面可能还在重构中，或者地址有误"
      action={<Button onClick={() => navigate("/")}>返回发现音乐</Button>}
    />
  );
}

export function StandalonePage({ title, description }: { title: string; description: string }) {
  return (
    <div className="flex h-full items-center justify-center p-6">
      <EmptyState icon={<RiMusic2Line size={24} />} title={title} description={description} />
    </div>
  );
}

export function DesktopLyricsPage() {
  return (
    <div className="text-ink-soft flex h-full items-center justify-center text-sm">桌面歌词将在后续重构阶段实现</div>
  );
}
