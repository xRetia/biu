import { useEffect, useState } from "react";

import { addToast, Button, Input, Select, SelectItem, Switch } from "@heroui/react";

function detail(error: unknown) {
  return typeof error === "string" ? error : error instanceof Error ? error.message : "操作失败，请重试";
}

/** 和后端一样补全路径再比较。主机名不分大小写，后面的路径要分。 */
const plain = (address: string) => {
  const text = address.trim();
  if (!URL.canParse(text)) return text;
  const url = new URL(text);
  const path = url.pathname.replace(/\/+$/, "");
  url.pathname = path.endsWith("/chat/completions") ? path : (path || "/v1") + "/chat/completions";
  return url.href;
};

/** Key 只在输入时经过界面。保存后由后端加密存放，不再读回。 */
export default function VideoApiSettings() {
  const [saved, setSaved] = useState<VideoLyricApiSettings>();
  const [provider, setProvider] = useState("");
  const [model, setModel] = useState("");
  const [baseUrl, setBaseUrl] = useState("");
  const [key, setKey] = useState("");
  const [busy, setBusy] = useState<"save" | "test">();
  const [error, setError] = useState("");
  const bridge = window.electron?.videoLyrics;

  function show(next: VideoLyricApiSettings, id = next.provider) {
    setSaved(next);
    setProvider(id);
    setModel(next.providers.find(p => p.id === id)?.model ?? "");
    setBaseUrl(next.baseUrl);
    setKey("");
  }

  useEffect(() => {
    let closed = false;
    void bridge
      ?.api?.()
      .then(next => {
        if (!closed) show(next);
      })
      .catch(reason => {
        if (!closed) setError(detail(reason));
      });
    return () => {
      closed = true;
    };
  }, [bridge]);

  if (!bridge?.api || !saved) return error ? <p className="text-danger text-sm">{error}</p> : null;
  const current = saved.providers.find(p => p.id === provider);
  const custom = provider === "custom";
  // 保存的 Key 只用于当时填写的地址。
  const moved = custom && !!current?.hasKey && plain(baseUrl) !== plain(saved.baseUrl);
  const hasKey = !!current?.hasKey && !moved;
  const ready = !!model.trim() && (custom ? !!baseUrl.trim() : !!key.trim() || hasKey);
  const unsaved =
    !!key.trim() ||
    provider !== saved.provider ||
    model.trim() !== (current?.model ?? "") ||
    (custom && baseUrl.trim() !== saved.baseUrl);
  const filled = (enabled: boolean): VideoLyricApiUpdate => ({
    enabled,
    provider,
    model: model.trim(),
    baseUrl: baseUrl.trim(),
    ...(key.trim() && { key: key.trim() }),
  });

  /** 出错时在表单里说明，并弹出提示，滚动到别处也能看到。 */
  async function run(kind: "save" | "test", failed: string, work: () => Promise<void>) {
    setBusy(kind);
    setError("");
    try {
      await work();
    } catch (reason) {
      const text = detail(reason);
      setError(text);
      addToast({ title: failed, description: text, color: "danger" });
    } finally {
      setBusy(undefined);
    }
  }

  const submit = (enabled: boolean) =>
    run("save", "没有保存", async () => {
      if (!bridge.saveApi) return;
      show(await bridge.saveApi(filled(enabled)));
      addToast({ title: enabled ? "已开启看图模型识别" : "已保存，仍使用本机识别", color: "success" });
    });

  // 只关开关时不提交表单里还没保存的内容。
  const turnOff = () =>
    run("save", "没有关闭", async () => {
      if (!bridge.saveApi || !saved) return;
      const used = saved.providers.find(p => p.id === saved.provider);
      const { baseUrl: address } = saved;
      const next = { enabled: false, provider: saved.provider, model: used?.model ?? "", baseUrl: address };
      setSaved(await bridge.saveApi(next));
      addToast({ title: "已改回本机识别", color: "success" });
    });

  const test = () =>
    run("test", "连接失败：" + (current?.name ?? "") + " " + model.trim(), async () => {
      await bridge.testApi?.(filled(!!saved?.enabled));
      addToast({
        title: "连接正常，" + model.trim() + "可以看图",
        description: unsaved ? "填写的内容还没有保存" : undefined,
        color: "success",
      });
    });

  const forget = () =>
    run("save", "没有删除", async () => {
      if (!bridge.forgetApi) return;
      const off = !!saved?.enabled && saved.provider === provider;
      setSaved(await bridge.forgetApi(provider));
      setKey("");
      addToast({
        title: "已删除" + (current?.name ?? "") + "的 Key",
        description: off ? "已改回本机识别" : undefined,
        color: "success",
      });
    });

  return (
    <div className="flex max-w-[640px] flex-col gap-4 text-sm">
      <div className="flex items-start justify-between gap-6">
        <div>
          <div className="font-medium">用看图模型识别视频字幕</div>
          <p className="text-default-500 mt-1 text-xs leading-5">
            提取视频歌词时，把裁好的每句字幕小图发给你选的服务商照图抄写。不发送视频、音频、歌名和账号信息。
            时间和分行仍在本机完成，所以需要先装好中文增强包，第一次提取时会自动下载。调用失败会自动改用本机识别。费用由服务商向你收取。
          </p>
        </div>
        <Switch
          aria-label="用看图模型识别视频字幕"
          isSelected={saved.enabled}
          isDisabled={!!busy || (!saved.enabled && !ready)}
          onValueChange={enabled => void (enabled ? submit(true) : turnOff())}
        />
      </div>
      <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
        <Select
          label="服务商"
          size="sm"
          disallowEmptySelection
          isDisabled={!!busy}
          selectedKeys={new Set([provider])}
          onSelectionChange={keys => {
            const id = Array.from(keys)[0];
            if (typeof id !== "string") return;
            setProvider(id);
            setModel(saved.providers.find(p => p.id === id)?.model ?? "");
            setBaseUrl(saved.baseUrl);
            setKey("");
            setError("");
          }}
        >
          {saved.providers.map(p => (
            <SelectItem key={p.id}>{p.name}</SelectItem>
          ))}
        </Select>
        <Input
          label="型号"
          size="sm"
          isDisabled={!!busy}
          value={model}
          onValueChange={setModel}
          placeholder={custom ? "填写服务里能看图的型号名称" : undefined}
          description={current?.models.length ? "可选：" + current.models.join("、") : undefined}
        />
      </div>
      {custom && (
        <Input
          label="接口地址"
          size="sm"
          isDisabled={!!busy}
          value={baseUrl}
          onValueChange={setBaseUrl}
          placeholder="http://localhost:11434"
          description="兼容 OpenAI 格式的接口。Ollama 填 http://localhost:11434，LM Studio 填 http://localhost:1234。非本机的地址必须使用 https。"
        />
      )}
      <Input
        label={custom ? "API Key（本机服务可留空）" : "API Key"}
        size="sm"
        type="password"
        autoComplete="off"
        spellCheck="false"
        isDisabled={!!busy}
        value={key}
        onValueChange={setKey}
        placeholder={moved ? "地址已更改，请重新填写 Key" : hasKey ? "已保存，留空则继续使用" : "粘贴你自己的 Key"}
        description="Key 由 Windows 加密后只保存在这台电脑，保存后不会再显示，也不会随设置导出。"
      />
      {error && (
        <p role="alert" className="text-danger text-sm">
          {error}
        </p>
      )}
      <div className="flex flex-wrap gap-2">
        <Button
          size="sm"
          color="primary"
          isLoading={busy === "save"}
          isDisabled={!!busy || !ready}
          onPress={() => void submit(true)}
        >
          保存并开启
        </Button>
        <Button
          size="sm"
          variant="flat"
          isLoading={busy === "test"}
          isDisabled={!!busy || !ready}
          onPress={() => void test()}
        >
          测试连接
        </Button>
        {current?.hasKey && (
          <Button size="sm" variant="light" color="danger" isDisabled={!!busy} onPress={() => void forget()}>
            删除 Key
          </Button>
        )}
        {current?.site && (
          <Button size="sm" variant="light" onPress={() => void window.electron.openExternal(current.site)}>
            去{current.name}创建 Key
          </Button>
        )}
      </div>
      <p className="text-default-500 text-xs">测试连接只发送一张内置的数字图片，不会用到你的视频。</p>
    </div>
  );
}
