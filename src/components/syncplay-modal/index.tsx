import { useEffect, useMemo, useRef, useState } from "react";

import {
  Button,
  Chip,
  Dropdown,
  DropdownItem,
  DropdownMenu,
  DropdownTrigger,
  Input,
  Modal,
  ModalBody,
  ModalContent,
  ModalHeader,
  ScrollShadow,
  Select,
  SelectItem,
  Tooltip,
  addToast,
} from "@heroui/react";
import {
  RiCloseLine,
  RiErrorWarningLine,
  RiGroupLine,
  RiLogoutBoxLine,
  RiMoreLine,
  RiSendPlaneLine,
  RiShareLine,
} from "@remixicon/react";

import { glassMenuClassName } from "@/common/constants/glass";
import {
  grantRoomAdmin,
  joinSyncplayRoom,
  kickRoomMember,
  leaveSyncplayRoom,
  refreshSyncplayMembers,
  revokeRoomAdmin,
  sendSyncplayChat,
  setRoomSongRequestPolicy,
  transferRoomHost,
  unbanRoomMember,
  updateRoomPassword,
} from "@/common/utils/syncplay-controller";
import { stripSyncplayRoomKeySuffix } from "@/common/utils/syncplay-room-key";
import IconButton from "@/components/icon-button";
import Image from "@/components/image";
import ShareRoomModal from "@/components/share-room-modal";
import { useBBPTokenStore } from "@/store/bbp-token";
import { useModalStore } from "@/store/modal";
import { useSyncplayStore } from "@/store/syncplay";
import { useUser } from "@/store/user";

import {
  BACKUP_SERVER_HOST,
  detectServerChoice,
  OFFICIAL_SERVER_HOST,
  serverHostForChoice,
  serverPortForChoice,
  type ServerChoice,
} from "./server-choice";

interface Props {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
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
  const serverEnforced = useSyncplayStore(s => s.serverEnforced);
  const roomHasPassword = useSyncplayStore(s => s.roomHasPassword);
  const roomBans = useSyncplayStore(s => s.roomBans);
  const admins = useSyncplayStore(s => s.admins);
  const songRequestPolicy = useSyncplayStore(s => s.songRequestPolicy);
  const avatars = useSyncplayStore(s => s.avatars);
  const roomShareLink = useSyncplayStore(s => s.roomShareLink);
  const roomShareDeepLink = useSyncplayStore(s => s.roomShareDeepLink);
  const syncplayInvite = useModalStore(s => s.syncplayInvite);
  const onOpenConfirmModal = useModalStore(s => s.onOpenConfirmModal);
  const biliUser = useUser(s => s.user);
  const bbpAccount = useBBPTokenStore(s => s.account);
  const isHost = Boolean(hostName) && hostName === username;
  const selfIsAdmin = serverEnforced && admins.includes(username);
  const biliName = biliUser?.isLogin ? biliUser.uname : "";
  const preferredName = (biliName || username || bbpAccount?.name || "").slice(0, 16);
  const fallbackName = useMemo(() => `Biu${Math.floor(1000 + Math.random() * 9000)}`, []);
  const defaultName = preferredName || fallbackName;

  const [serverChoice, setServerChoice] = useState<ServerChoice>(() => detectServerChoice(serverHost));
  const [customHost, setCustomHost] = useState<string | undefined>(() =>
    detectServerChoice(serverHost) === "custom" ? serverHost : undefined,
  );
  const [customPort, setCustomPort] = useState(() => (detectServerChoice(serverHost) === "custom" ? serverPort : 443));
  const [name, setName] = useState(defaultName);
  const [roomName, setRoomName] = useState(room);
  const [roomPassword, setRoomPassword] = useState(password);
  const [newRoomPassword, setNewRoomPassword] = useState("");
  const [chatText, setChatText] = useState("");
  const [joining, setJoining] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [inviteToken, setInviteToken] = useState<string | undefined>();
  const [fromInvite, setFromInvite] = useState(false);
  const chatEndRef = useRef<HTMLDivElement | null>(null);

  const connected = status === "connected";
  const showRoom = status === "connected" || status === "reconnecting";
  const permissionTipLines = serverEnforced
    ? [
        "房主：控场播放与队列",
        "管理员：仅可点歌与改列表（不可删当前曲）",
        "播放列表随房主同步；切歌、模式与倍速需权限",
        "无权限时请向房主或管理员申请",
      ]
    : ["兼容模式：房主设定点歌权限", "播放列表随房主同步", "无权限时请向房主或管理员申请"];

  useEffect(() => {
    if (!isOpen) return;
    const choice = detectServerChoice(serverHost);
    setServerChoice(choice);
    setCustomHost(choice === "custom" ? serverHost : undefined);
    setCustomPort(choice === "custom" ? serverPort : 443);
    setName(defaultName);
    setRoomName(stripSyncplayRoomKeySuffix(room));
    setInviteToken(undefined);
    setFromInvite(false);
  }, [isOpen, serverHost, serverPort, room, defaultName]);

  // 房主改密后 store.password 会更新，加入表单需要跟着回显，否则重进会用旧密码
  useEffect(() => {
    if (!isOpen) return;
    setRoomPassword(password);
  }, [isOpen, password]);

  // 通过分享链接打开时填入房间信息，等待用户确认后加入
  useEffect(() => {
    if (!isOpen || !syncplayInvite) return;
    const choice = detectServerChoice(syncplayInvite.host);
    setServerChoice(choice);
    setCustomHost(choice === "custom" ? syncplayInvite.host : undefined);
    setCustomPort(choice === "custom" ? syncplayInvite.port : 443);
    setRoomName(syncplayInvite.room);
    setRoomPassword(syncplayInvite.password ?? "");
    setInviteToken(syncplayInvite.invite);
    setFromInvite(true);
    useModalStore.getState().consumeSyncplayInvite();
  }, [isOpen, syncplayInvite]);

  const handleServerChoiceChange = (choice: ServerChoice) => {
    setServerChoice(choice);
    setInviteToken(undefined);
    setFromInvite(false);
  };

  const handleRoomNameChange = (value: string) => {
    setRoomName(value);
    setInviteToken(undefined);
    setFromInvite(false);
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
    const serverHost = serverHostForChoice(serverChoice, customHost);
    if (!serverHost) {
      addToast({ title: "请填写自定义服务器地址", color: "warning" });
      return;
    }
    setJoining(true);
    try {
      await joinSyncplayRoom({
        serverHost,
        serverPort: serverPortForChoice(serverChoice, customPort),
        username: name,
        room: roomName,
        roomPassword: roomPassword.trim() || undefined,
        inviteToken: fromInvite ? inviteToken : undefined,
        allowCreate: !fromInvite,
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

  const handleRequestLeave = () => {
    onOpenConfirmModal({
      title: "确认退出房间吗？",
      type: "danger",
      confirmText: "退出房间",
      onConfirm: async () => {
        try {
          await handleLeave();
          return true;
        } catch {
          addToast({ title: "退出房间失败", color: "danger" });
          return false;
        }
      },
    });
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
        hideCloseButton
        classNames={{
          base: "overflow-hidden bg-white/80 dark:bg-background/70 backdrop-blur-2xl backdrop-saturate-150",
          body: "rounded-medium",
        }}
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
            {connected && !serverEnforced && (
              <Chip size="sm" variant="flat" color="warning" className="ml-1">
                兼容模式功能缺失
              </Chip>
            )}
            <div className="ml-auto flex shrink-0 items-center gap-1">
              {showRoom && (
                <>
                  <IconButton
                    radius="full"
                    variant="flat"
                    size="sm"
                    className="size-8 min-w-8"
                    tooltip="分享房间"
                    aria-label="分享房间"
                    onPress={() => setShareOpen(true)}
                  >
                    <RiShareLine size={16} />
                  </IconButton>
                  <IconButton
                    radius="full"
                    variant="flat"
                    color="danger"
                    size="sm"
                    className="size-8 min-w-8"
                    tooltip="退出房间"
                    aria-label="退出房间"
                    onPress={handleRequestLeave}
                  >
                    <RiLogoutBoxLine size={16} />
                  </IconButton>
                </>
              )}
              <IconButton
                radius="full"
                variant="flat"
                size="sm"
                className="size-8 min-w-8"
                tooltip="关闭"
                aria-label="关闭一起听"
                onPress={() => onOpenChange(false)}
              >
                <RiCloseLine size={16} />
              </IconButton>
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
                    <SelectItem key="official" textValue={OFFICIAL_SERVER_HOST}>
                      {`${OFFICIAL_SERVER_HOST}（官方服）`}
                    </SelectItem>
                    <SelectItem key="backup" textValue={BACKUP_SERVER_HOST}>
                      {`${BACKUP_SERVER_HOST}（备用服务器）`}
                    </SelectItem>
                    <SelectItem key="custom" textValue="自定义服务器">
                      自定义服务器
                    </SelectItem>
                  </Select>
                </div>
                {serverChoice === "custom" && (
                  <div className="flex gap-2">
                    <Input
                      label="自定义服务器地址"
                      labelPlacement="outside"
                      className="flex-1"
                      value={customHost ?? ""}
                      onValueChange={value => {
                        setCustomHost(value);
                        setInviteToken(undefined);
                        setFromInvite(false);
                      }}
                      placeholder="域名、IP 或 wss://example.com"
                      isDisabled={joining || status === "connecting"}
                    />
                    <Input
                      label="端口"
                      labelPlacement="outside"
                      className="w-28"
                      value={String(customPort)}
                      onValueChange={value => {
                        setCustomPort(Number(value) || 443);
                        setInviteToken(undefined);
                        setFromInvite(false);
                      }}
                      placeholder="443"
                      isDisabled={joining || status === "connecting"}
                    />
                  </div>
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
                    onValueChange={handleRoomNameChange}
                    placeholder="和好友约定同一个房间名"
                    maxLength={35}
                    isDisabled={joining || status === "connecting"}
                  />
                </div>
                <Input
                  label="房间密码（可选）"
                  labelPlacement="outside"
                  type="password"
                  value={roomPassword}
                  onValueChange={setRoomPassword}
                  maxLength={64}
                  placeholder="不填则无密码；填写后成员必须输对密码才能进房"
                  isDisabled={joining || status === "connecting"}
                />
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
                <div className="flex items-center gap-2">
                  <span className="text-foreground-500 text-xs">
                    {members.length} 人在房间{hostName ? ` · 房主：${hostName}` : ""}
                  </span>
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
                                {member.name !== username &&
                                  (isHost || (selfIsAdmin && member.name !== hostName && !isMemberAdmin)) && (
                                    <MemberActionsMenu
                                      memberName={member.name}
                                      canManageRoles={isHost}
                                      isMemberAdmin={isMemberAdmin}
                                      onToggleAdmin={() =>
                                        isMemberAdmin ? revokeRoomAdmin(member.name) : grantRoomAdmin(member.name)
                                      }
                                      onTransferHost={() => transferRoomHost(member.name)}
                                      onKick={() => kickRoomMember(member.name)}
                                    />
                                  )}
                              </div>
                            );
                          })}
                        </div>
                      </ScrollShadow>
                    </div>

                    <div className="flex items-center gap-1.5">
                      <Tooltip
                        closeDelay={0}
                        classNames={{ content: "max-w-xs" }}
                        content={
                          <div className="flex flex-col gap-1 text-xs leading-relaxed">
                            {permissionTipLines.map(line => (
                              <span key={line}>{line}</span>
                            ))}
                          </div>
                        }
                      >
                        <span
                          className="text-foreground-500 inline-flex cursor-help items-center"
                          aria-label="权限说明"
                        >
                          <RiErrorWarningLine size={16} />
                        </span>
                      </Tooltip>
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
                      <p className="text-foreground-500 mb-1 text-xs">
                        房间密码：
                        {serverEnforced
                          ? roomHasPassword
                            ? "已开启密码保护（进房须密码）"
                            : "未设密码（任何人可直接加入）"
                          : "兼容模式（客户端密码隔离）"}
                      </p>
                      {isHost ? (
                        <div className="flex gap-1.5">
                          <Input
                            size="sm"
                            type="password"
                            value={newRoomPassword}
                            onValueChange={setNewRoomPassword}
                            maxLength={64}
                            placeholder={serverEnforced ? "输入新密码，留空则清除密码" : "原版服务器不支持房内改密"}
                            className="flex-1"
                            onKeyDown={event => {
                              if (event.key === "Enter") {
                                event.preventDefault();
                                void updateRoomPassword(newRoomPassword).then(() => setNewRoomPassword(""));
                              }
                            }}
                          />
                          <Button
                            size="sm"
                            variant="flat"
                            onPress={() => {
                              void updateRoomPassword(newRoomPassword).then(() => setNewRoomPassword(""));
                            }}
                          >
                            确定
                          </Button>
                        </div>
                      ) : (
                        serverEnforced && <p className="text-foreground-500 text-xs">仅房主可修改房间密码</p>
                      )}
                    </div>

                    {isHost && serverEnforced && roomBans.length > 0 && (
                      <div>
                        <p className="text-foreground-500 mb-1 text-xs">黑名单（{roomBans.length} 人，仅房主可移出）</p>
                        <div className="flex flex-wrap gap-1.5">
                          {roomBans.map(banName => (
                            <Chip
                              key={banName}
                              size="sm"
                              variant="flat"
                              color="danger"
                              onClose={() => unbanRoomMember(banName)}
                            >
                              {banName}
                            </Chip>
                          ))}
                        </div>
                      </div>
                    )}
                  </div>

                  <div className="flex min-w-0 flex-col gap-2">
                    <p className="text-foreground-500 text-xs">聊天</p>
                    <ScrollShadow
                      className="max-h-80 min-h-48 rounded-md bg-black/5 p-2 select-text dark:bg-white/5"
                      size={12}
                    >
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
        shareLink={roomShareLink}
        shareDeepLink={roomShareDeepLink}
      />
    </>
  );
};

interface MemberActionsMenuProps {
  memberName: string;
  canManageRoles: boolean;
  isMemberAdmin: boolean;
  onToggleAdmin: () => void;
  onTransferHost: () => void;
  onKick: () => void;
}

const MemberActionsMenu = ({
  memberName,
  canManageRoles,
  isMemberAdmin,
  onToggleAdmin,
  onTransferHost,
  onKick,
}: MemberActionsMenuProps) => {
  const items: Array<{ key: string; label: string; danger: boolean; run: () => void }> = [
    ...(canManageRoles
      ? [
          {
            key: "toggle-admin",
            label: isMemberAdmin ? "取消管理员" : "设为管理员",
            danger: false,
            run: onToggleAdmin,
          },
          { key: "transfer-host", label: "移交房主", danger: false, run: onTransferHost },
        ]
      : []),
    { key: "kick", label: "踢出", danger: true, run: onKick },
  ];

  return (
    <Dropdown disableAnimation placement="right" shouldBlockScroll={false} classNames={{ content: glassMenuClassName }}>
      <DropdownTrigger>
        <Button
          size="sm"
          variant="light"
          isIconOnly
          aria-label={`成员 ${memberName} 更多操作`}
          className="text-foreground-500 h-6 w-6 min-w-0"
        >
          <RiMoreLine size={16} />
        </Button>
      </DropdownTrigger>
      <DropdownMenu aria-label={`成员 ${memberName} 操作`} variant="flat">
        {items.map(item => (
          <DropdownItem
            key={item.key}
            color={item.danger ? "danger" : undefined}
            className={item.danger ? "text-danger" : undefined}
            onPress={item.run}
          >
            {item.label}
          </DropdownItem>
        ))}
      </DropdownMenu>
    </Dropdown>
  );
};

export default SyncplayModal;
