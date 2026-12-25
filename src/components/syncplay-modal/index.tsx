import { useEffect, useMemo, useRef, useState } from "react";

import {
  Button,
  Chip,
  Input,
  Modal,
  ModalBody,
  ModalContent,
  ModalHeader,
  ScrollShadow,
  Select,
  SelectItem,
  addToast,
} from "@heroui/react";
import { RiFileTextLine, RiGroupLine, RiLogoutBoxLine, RiSendPlaneLine, RiShareLine } from "@remixicon/react";

import {
  grantRoomAdmin,
  joinSyncplayRoom,
  leaveSyncplayRoom,
  refreshSyncplayMembers,
  revokeRoomAdmin,
  sendSyncplayChat,
  setRoomSongRequestPolicy,
  transferRoomHost,
} from "@/common/utils/syncplay-controller";
import { stripSyncplayRoomKeySuffix } from "@/common/utils/syncplay-room-key";
import Image from "@/components/image";
import ShareRoomModal from "@/components/share-room-modal";
import { useBBPTokenStore } from "@/store/bbp-token";
import { useModalStore } from "@/store/modal";
import { useSyncplayStore } from "@/store/syncplay";
import { useUser } from "@/store/user";

interface Props {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
}

type ServerChoice = "biu" | "sakura" | "official" | "custom";

const BIU_SERVER_HOST = "wss://biumusic.xyz";
const SAKURA_SERVER_HOST = "frp-art.com";
const SAKURA_SERVER_PORT = "43733";
const OFFICIAL_SERVER_HOST = "syncplay.pl";
const OFFICIAL_SERVER_PORTS = [8995, 8996, 8997, 8998, 8999];
const BIU_SERVER_PORT = "443";
const CUSTOM_SERVER_STORAGE_KEY = "syncplay-custom-server";

interface CustomServer {
  host: string;
  port: string;
}

function readCustomServer(): CustomServer | undefined {
  try {
    const raw = localStorage.getItem(CUSTOM_SERVER_STORAGE_KEY);
    if (!raw) return undefined;
    const parsed = JSON.parse(raw) as CustomServer;
    if (parsed && typeof parsed.host === "string" && parsed.host.trim()) {
      return { host: parsed.host, port: String(parsed.port ?? "8999") };
    }
  } catch {
    // 存储不可用时忽略
  }
  return undefined;
}

function saveCustomServer(host: string, port: string) {
  try {
    localStorage.setItem(CUSTOM_SERVER_STORAGE_KEY, JSON.stringify({ host: host.trim(), port }));
  } catch {
    // 存储不可用时忽略
  }
}

function detectServerChoice(host: string, port: number): ServerChoice {
  const trimmed = host.trim();
  if (trimmed === BIU_SERVER_HOST) return "biu";
  if (trimmed === SAKURA_SERVER_HOST && String(port) === SAKURA_SERVER_PORT) return "sakura";
  if (trimmed === OFFICIAL_SERVER_HOST && OFFICIAL_SERVER_PORTS.includes(port)) return "official";
  return "custom";
}

const SyncplayModal = ({ isOpen, onOpenChange }: Props) => {
  const status = useSyncplayStore(s => s.status);
  const serverHost = useSyncplayStore(s => s.serverHost);
  const serverPort = useSyncplayStore(s => s.serverPort);
  const username = useSyncplayStore(s => s.username);
  const room = useSyncplayStore(s => s.room);
  const password = useSyncplayStore(s => s.password);
  const error = useSyncplayStore(s => s.error);
  const motd = useSyncplayStore(s => s.motd);
  const serverVersion = useSyncplayStore(s => s.serverVersion);
  const members = useSyncplayStore(s => s.members);
  const chat = useSyncplayStore(s => s.chat);
  const hostName = useSyncplayStore(s => s.hostName);
  const admins = useSyncplayStore(s => s.admins);
  const songRequestPolicy = useSyncplayStore(s => s.songRequestPolicy);
  const avatars = useSyncplayStore(s => s.avatars);
  const syncplayInvite = useModalStore(s => s.syncplayInvite);
  const biliUser = useUser(s => s.user);
  const bbpAccount = useBBPTokenStore(s => s.account);
  const isHost = Boolean(hostName) && hostName === username;
  const biliName = biliUser?.isLogin ? biliUser.uname : "";
  const preferredName = (biliName || username || bbpAccount?.name || "").slice(0, 16);
  const fallbackName = useMemo(() => `Biu${Math.floor(1000 + Math.random() * 9000)}`, []);
  const defaultName = preferredName || fallbackName;

  const [host, setHost] = useState(serverHost);
  const [port, setPort] = useState(String(serverPort));
  const [serverChoice, setServerChoice] = useState<ServerChoice>(() => detectServerChoice(serverHost, serverPort));
  const [name, setName] = useState(defaultName);
  const [roomName, setRoomName] = useState(room);
  const [roomPassword, setRoomPassword] = useState(password);
  const [serverPassword, setServerPassword] = useState("");
  const [chatText, setChatText] = useState("");
  const [joining, setJoining] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  const connected = status === "connected";
  const showRoom = status === "connected" || status === "reconnecting";

  useEffect(() => {
    if (!isOpen) return;
    setServerChoice(detectServerChoice(serverHost, serverPort));
    setHost(serverHost);
    setPort(String(serverPort));
    setName(defaultName);
    setRoomName(stripSyncplayRoomKeySuffix(room));
  }, [isOpen, serverHost, serverPort, username, room, defaultName]);

  // 通过分享链接打开时填入房间信息，等待用户确认后加入
  useEffect(() => {
    if (!isOpen || !syncplayInvite) return;
    setServerChoice(detectServerChoice(syncplayInvite.host, syncplayInvite.port));
    setHost(syncplayInvite.host);
    setPort(String(syncplayInvite.port));
    setRoomName(syncplayInvite.room);
    setRoomPassword(syncplayInvite.password ?? "");
    useModalStore.getState().consumeSyncplayInvite();
  }, [isOpen, syncplayInvite]);

  const handleServerChoiceChange = (choice: ServerChoice) => {
    setServerChoice(choice);
    if (choice === "biu") {
      setHost(BIU_SERVER_HOST);
      setPort(BIU_SERVER_PORT);
      return;
    }
    if (choice === "sakura") {
      setHost(SAKURA_SERVER_HOST);
      setPort(SAKURA_SERVER_PORT);
      return;
    }
    if (choice === "official") {
      setHost(OFFICIAL_SERVER_HOST);
      setPort(prev => (OFFICIAL_SERVER_PORTS.includes(Number(prev)) ? prev : "8999"));
      return;
    }
    const trimmed = host.trim();
    if (trimmed === BIU_SERVER_HOST || trimmed === SAKURA_SERVER_HOST || trimmed === OFFICIAL_SERVER_HOST) {
      setHost("");
    }
    const saved = readCustomServer();
    if (saved) {
      setHost(saved.host);
      setPort(saved.port);
      return;
    }
    setPort(prev => {
      const value = Number(prev);
      return Number.isInteger(value) && value >= 1 && value <= 65535 ? prev : "8999";
    });
  };

  useEffect(() => {
    if (!isOpen || !connected) return;
    refreshSyncplayMembers();
  }, [isOpen, connected]);

  useEffect(() => {
    if (!connected) return;
    chatEndRef.current?.scrollIntoView({ block: "end" });
  }, [chat, connected]);

  const handleJoin = async () => {
    const trimmedHost = host.trim();
    const isWs = /^(wss?|https?):\/\//i.test(trimmedHost);
    const parsedPort = isWs ? 443 : Number(port);
    if (!isWs && (!Number.isInteger(parsedPort) || parsedPort <= 0 || parsedPort > 65535)) {
      addToast({ title: "端口不合法", color: "danger" });
      return;
    }
    if (serverChoice === "custom") saveCustomServer(trimmedHost, String(parsedPort));
    setJoining(true);
    try {
      await joinSyncplayRoom({
        serverHost: trimmedHost,
        serverPort: parsedPort,
        username: name,
        room: roomName,
        password: serverPassword.trim() || undefined,
        roomPassword: roomPassword.trim() || undefined,
      });
    } catch (cause) {
      const message = cause instanceof Error ? cause.message : String(cause);
      addToast({ title: message || "连接失败", color: "danger" });
    } finally {
      setJoining(false);
    }
  };

  const handleLeave = async () => {
    await leaveSyncplayRoom();
    addToast({ title: "已退出一起听房间", color: "success" });
  };

  const handleSendChat = () => {
    if (!chatText.trim()) return;
    sendSyncplayChat(chatText);
    setChatText("");
  };

  return (
    <>
      <Modal
        size="xl"
        radius="md"
        scrollBehavior="inside"
        isOpen={isOpen}
        onOpenChange={onOpenChange}
        disableAnimation
        classNames={{ base: "bg-white/80 dark:bg-background/70 backdrop-blur-2xl backdrop-saturate-150" }}
      >
        <ModalContent>
          <ModalHeader className="flex items-center gap-2">
            <RiGroupLine size={20} />
            <span>一起听</span>
            {showRoom && (
              <Chip size="sm" color={status === "connected" ? "success" : "warning"} variant="flat" className="ml-1">
                {status === "connected"
                  ? stripSyncplayRoomKeySuffix(room)
                  : `${stripSyncplayRoomKeySuffix(room)} · 重连中`}
              </Chip>
            )}
            {connected && serverVersion && (
              <Chip size="sm" variant="flat" className="ml-1">
                服务器 {serverVersion}
              </Chip>
            )}
            <div className="ml-auto flex items-center gap-1">
              <Button
                size="sm"
                variant="flat"
                isIconOnly
                aria-label="打开日志目录"
                onPress={() => {
                  void window.electron?.openLogDir?.().then(ok => {
                    if (ok === false) addToast({ title: "无法打开日志目录", color: "warning" });
                  });
                }}
              >
                <RiFileTextLine size={16} />
              </Button>
              {showRoom && (
                <Button
                  size="sm"
                  variant="flat"
                  startContent={<RiShareLine size={16} />}
                  onPress={() => setShareOpen(true)}
                >
                  分享房间
                </Button>
              )}
            </div>
          </ModalHeader>
          <ModalBody className="gap-4 pb-6">
            {!showRoom ? (
              <div className="flex flex-col gap-3">
                <p className="text-foreground-500 text-sm">
                  每个成员各自从 B 站取流并在本地播放，房间只同步队列与播放进度。
                </p>
                <div className="flex gap-2">
                  <Select
                    label="服务器"
                    labelPlacement="outside"
                    className="flex-1"
                    disallowEmptySelection
                    selectionMode="single"
                    selectedKeys={new Set([serverChoice])}
                    onSelectionChange={keys => {
                      if (keys === "all") return;
                      const selected = Array.from(keys)[0] as ServerChoice | undefined;
                      if (selected) handleServerChoiceChange(selected);
                    }}
                    isDisabled={joining || status === "connecting"}
                    listboxProps={{ color: "primary" }}
                  >
                    <SelectItem key="biu" textValue={BIU_SERVER_HOST}>
                      {`${BIU_SERVER_HOST}（官方）`}
                    </SelectItem>
                    <SelectItem key="sakura" textValue={SAKURA_SERVER_HOST}>
                      {`${SAKURA_SERVER_HOST}:${SAKURA_SERVER_PORT}（备用线路）`}
                    </SelectItem>
                    <SelectItem key="official" textValue={OFFICIAL_SERVER_HOST}>
                      Syncplay免费服务器
                    </SelectItem>
                    <SelectItem key="custom" textValue="自定义服务器">
                      自定义服务器
                    </SelectItem>
                  </Select>
                  {serverChoice === "custom" ? (
                    <Input
                      label="端口"
                      labelPlacement="outside"
                      value={port}
                      onValueChange={setPort}
                      placeholder="8999"
                      className="w-28"
                      isDisabled={joining || status === "connecting"}
                    />
                  ) : serverChoice === "biu" || serverChoice === "sakura" ? (
                    <Select
                      label="端口"
                      labelPlacement="outside"
                      className="w-28"
                      disallowEmptySelection
                      selectedKeys={new Set([serverChoice === "biu" ? BIU_SERVER_PORT : SAKURA_SERVER_PORT])}
                      isDisabled={joining || status === "connecting"}
                      listboxProps={{ color: "primary" }}
                    >
                      <SelectItem key={serverChoice === "biu" ? BIU_SERVER_PORT : SAKURA_SERVER_PORT}>
                        {serverChoice === "biu" ? BIU_SERVER_PORT : SAKURA_SERVER_PORT}
                      </SelectItem>
                    </Select>
                  ) : (
                    <Select
                      label="端口"
                      labelPlacement="outside"
                      className="w-28"
                      disallowEmptySelection
                      selectedKeys={new Set([OFFICIAL_SERVER_PORTS.includes(Number(port)) ? port : "8999"])}
                      onSelectionChange={keys => {
                        if (keys === "all") return;
                        const selected = Array.from(keys)[0];
                        if (selected !== undefined) setPort(String(selected));
                      }}
                      isDisabled={joining || status === "connecting"}
                      listboxProps={{ color: "primary" }}
                    >
                      {OFFICIAL_SERVER_PORTS.map(p => (
                        <SelectItem key={String(p)}>{String(p)}</SelectItem>
                      ))}
                    </Select>
                  )}
                </div>
                {serverChoice === "custom" && (
                  <Input
                    label="自定义服务器地址"
                    labelPlacement="outside"
                    value={host}
                    onValueChange={setHost}
                    placeholder="域名、IP 或 wss://example.com"
                    isDisabled={joining || status === "connecting"}
                  />
                )}
                <div className="flex gap-2">
                  <Input
                    label="昵称"
                    labelPlacement="outside"
                    value={name}
                    onValueChange={setName}
                    placeholder="最多 16 个字符"
                    maxLength={16}
                    isDisabled={joining || status === "connecting"}
                  />
                  <Input
                    label="房间名"
                    labelPlacement="outside"
                    value={roomName}
                    onValueChange={setRoomName}
                    placeholder="和好友约定同一个房间名"
                    maxLength={35}
                    isDisabled={joining || status === "connecting"}
                  />
                </div>
                <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                  <Input
                    label="房间密码（可选）"
                    labelPlacement="outside"
                    type="password"
                    value={roomPassword}
                    onValueChange={setRoomPassword}
                    placeholder="密码相同的成员才进同一房间"
                    isDisabled={joining || status === "connecting"}
                  />
                  <Input
                    label="服务器密码（可选）"
                    labelPlacement="outside"
                    type="password"
                    value={serverPassword}
                    onValueChange={setServerPassword}
                    placeholder="仅自建服务器设密码时填"
                    isDisabled={joining || status === "connecting"}
                  />
                </div>
                {error && <p className="text-danger text-sm">{error}</p>}
                {motd && <p className="text-foreground-500 text-xs whitespace-pre-line">{motd}</p>}
                <div className="flex gap-2">
                  <Button
                    color="primary"
                    className="flex-1"
                    onPress={handleJoin}
                    isLoading={joining || status === "connecting"}
                    isDisabled={joining || status === "connecting"}
                  >
                    加入房间
                  </Button>
                  {status === "connecting" && (
                    <Button
                      color="default"
                      variant="flat"
                      onPress={() => {
                        void handleLeave();
                      }}
                    >
                      取消
                    </Button>
                  )}
                </div>
              </div>
            ) : (
              <div className="flex flex-col gap-4">
                <div className="flex items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-foreground-500 text-xs">
                      {members.length} 人在房间{hostName ? ` · 房主：${hostName}` : ""}
                    </span>
                  </div>
                  <Button
                    size="sm"
                    color="danger"
                    variant="flat"
                    startContent={<RiLogoutBoxLine size={16} />}
                    onPress={handleLeave}
                  >
                    退出房间
                  </Button>
                </div>

                <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
                  <div className="flex min-w-0 flex-col gap-4">
                    <div>
                      <p className="text-foreground-500 mb-1 text-xs">成员</p>
                      <ScrollShadow className="max-h-40" size={12}>
                        <div className="flex flex-col gap-1">
                          {members.map(member => {
                            const isMemberAdmin = admins.includes(member.name);
                            return (
                              <div key={member.name} className="flex flex-wrap items-center gap-1.5">
                                {avatars[member.name] ? (
                                  <Image
                                    src={avatars[member.name]}
                                    width={24}
                                    height={24}
                                    radius="full"
                                    className="rounded-full"
                                    params="48w_48h_1c.avif"
                                  />
                                ) : (
                                  <div className="bg-default-200 flex size-6 items-center justify-center rounded-full text-xs">
                                    {member.name.slice(0, 1).toUpperCase()}
                                  </div>
                                )}
                                <Chip size="sm" variant="flat" color={member.name === username ? "primary" : "default"}>
                                  {member.name}
                                  {member.name === hostName ? " · 房主" : ""}
                                  {isMemberAdmin ? " · 管理员" : ""}
                                </Chip>
                                {isHost && member.name !== username && (
                                  <>
                                    <Button
                                      size="sm"
                                      variant="light"
                                      className="h-6 min-w-0 px-1 text-xs"
                                      onPress={() =>
                                        isMemberAdmin ? revokeRoomAdmin(member.name) : grantRoomAdmin(member.name)
                                      }
                                    >
                                      {isMemberAdmin ? "取消管理员" : "设为管理员"}
                                    </Button>
                                    <Button
                                      size="sm"
                                      variant="light"
                                      color="danger"
                                      className="h-6 min-w-0 px-1 text-xs"
                                      onPress={() => transferRoomHost(member.name)}
                                    >
                                      移交房主
                                    </Button>
                                  </>
                                )}
                              </div>
                            );
                          })}
                        </div>
                      </ScrollShadow>
                    </div>

                    <div>
                      <p className="text-foreground-500 mb-1 text-xs">
                        点歌权限：
                        {songRequestPolicy === "all"
                          ? "所有人可点歌"
                          : songRequestPolicy === "admin"
                            ? "仅管理员可点歌"
                            : "仅房主可点歌"}
                      </p>
                      {isHost && (
                        <div className="flex gap-1.5">
                          <Button
                            size="sm"
                            variant={songRequestPolicy === "all" ? "solid" : "flat"}
                            color={songRequestPolicy === "all" ? "primary" : "default"}
                            onPress={() => setRoomSongRequestPolicy("all")}
                          >
                            所有人
                          </Button>
                          <Button
                            size="sm"
                            variant={songRequestPolicy === "admin" ? "solid" : "flat"}
                            color={songRequestPolicy === "admin" ? "primary" : "default"}
                            onPress={() => setRoomSongRequestPolicy("admin")}
                          >
                            仅管理员
                          </Button>
                          <Button
                            size="sm"
                            variant={songRequestPolicy === "host" ? "solid" : "flat"}
                            color={songRequestPolicy === "host" ? "primary" : "default"}
                            onPress={() => setRoomSongRequestPolicy("host")}
                          >
                            仅房主
                          </Button>
                        </div>
                      )}
                    </div>

                    <div>
                      <p className="text-foreground-500 text-xs leading-relaxed">
                        播放列表默认跟随房主并同步到软件播放列表；有权限的成员可在软件内点歌、切歌、调整播放模式与倍速，无权限时会提示向房主或管理员申请。
                      </p>
                    </div>
                  </div>

                  <div className="flex min-w-0 flex-col gap-2">
                    <p className="text-foreground-500 text-xs">聊天</p>
                    <ScrollShadow className="max-h-80 min-h-48 rounded-md bg-black/5 p-2 dark:bg-white/5" size={12}>
                      {chat.length === 0 ? (
                        <p className="text-foreground-500 text-xs">还没有消息</p>
                      ) : (
                        chat.map((message, index) => (
                          <p key={`${message.at}-${index}`} className="text-sm break-all">
                            <span className="text-primary">{message.username}:</span> {message.message}
                          </p>
                        ))
                      )}
                      <div ref={chatEndRef} />
                    </ScrollShadow>
                    <div className="flex gap-2">
                      <Input
                        size="sm"
                        value={chatText}
                        onValueChange={setChatText}
                        placeholder={status === "connected" ? "发送消息" : "重连中，暂时无法发送"}
                        maxLength={150}
                        isDisabled={status !== "connected"}
                        onKeyDown={event => {
                          if (event.key === "Enter") {
                            event.preventDefault();
                            handleSendChat();
                          }
                        }}
                      />
                      <Button
                        isIconOnly
                        size="sm"
                        color="primary"
                        isDisabled={status !== "connected"}
                        onPress={handleSendChat}
                        aria-label="发送"
                      >
                        <RiSendPlaneLine size={16} />
                      </Button>
                    </div>
                  </div>
                </div>
              </div>
            )}
          </ModalBody>
        </ModalContent>
      </Modal>
      <ShareRoomModal
        isOpen={shareOpen}
        onOpenChange={setShareOpen}
        host={serverHost}
        port={serverPort}
        room={stripSyncplayRoomKeySuffix(room)}
        password={password || undefined}
      />
    </>
  );
};

export default SyncplayModal;
