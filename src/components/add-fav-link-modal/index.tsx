import { useCallback, useEffect, useState } from "react";
import { useNavigate } from "react-router";

import { Button, Input, Modal, ModalBody, ModalContent, ModalFooter, ModalHeader, addToast } from "@heroui/react";
import { RiExternalLinkLine, RiLink, RiStarFill, RiStarLine } from "@remixicon/react";

import type { BBPPlaylistPreview } from "@/service/bbp-types";
import type { FavFolderInfoData } from "@/service/fav-folder-info";

import { CollectionType } from "@/common/constants/collection";
import {
  collectBiliFavFolder,
  previewFavLink,
  subscribeBbpPlaylist,
  unfavoriteBiliFavFolder,
  type FavLinkPreview,
} from "@/common/utils/fav-action";
import { parseFavFolderLink } from "@/common/utils/fav-link";
import Image from "@/components/image";
import { useBBPPlaylistStore } from "@/store/bbp-playlist";
import { useBBPTokenStore } from "@/store/bbp-token";
import { useUser } from "@/store/user";

interface Props {
  isOpen: boolean;
  onOpenChange: (isOpen: boolean) => void;
  /** 通过深链打开时预填并自动解析的链接 */
  initialLink?: string;
  /** 每次通过深链打开时递增，用于重复触发解析 */
  requestKey?: number;
}

const AddFavLinkModal = ({ isOpen, onOpenChange, initialLink, requestKey }: Props) => {
  const navigate = useNavigate();
  const user = useUser(state => state.user);
  const bbpToken = useBBPTokenStore(state => state.token);
  const bbpPlaylists = useBBPPlaylistStore(state => state.playlists);

  const [value, setValue] = useState("");
  const [loading, setLoading] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [preview, setPreview] = useState<FavLinkPreview | null>(null);

  const resolve = useCallback(async (raw: string) => {
    const target = parseFavFolderLink(raw);
    if (!target) {
      setPreview(null);
      addToast({
        title: "无法识别链接",
        description:
          "支持 B 站收藏夹链接（space.bilibili.com/.../favlist?fid=...、medialist/detail/ml...）、BBPlayer 歌单链接或 Biu 分享链接",
        color: "warning",
      });
      return;
    }

    setLoading(true);
    setPreview(null);
    try {
      setPreview(await previewFavLink(target));
    } catch (error: any) {
      addToast({
        title: "解析链接失败",
        description: error?.message || "请检查链接或网络后重试",
        color: "danger",
      });
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    if (!isOpen) {
      setValue("");
      setPreview(null);
      setLoading(false);
      setSubmitting(false);
    }
  }, [isOpen]);

  useEffect(() => {
    if (!isOpen || !initialLink) return;
    setValue(initialLink);
    void resolve(initialLink);
  }, [isOpen, initialLink, requestKey, resolve]);

  const handleResolve = async () => {
    if (!value.trim()) {
      addToast({ title: "请输入收藏夹链接", color: "warning" });
      return;
    }
    await resolve(value);
  };

  const handleBiliToggle = async (info: FavFolderInfoData) => {
    if (!user?.isLogin) {
      addToast({ title: "请先登录 B 站账号", color: "warning" });
      return;
    }
    setSubmitting(true);
    try {
      if (info.fav_state === 1) {
        await unfavoriteBiliFavFolder(info);
        setPreview({ source: "bilibili", info: { ...info, fav_state: 0 } });
        addToast({ title: "已取消收藏", color: "success" });
      } else {
        const result = await collectBiliFavFolder(info);
        setPreview({ source: "bilibili", info: { ...info, fav_state: 1 } });
        addToast({
          title: result === "already" ? "已在收藏夹中" : "已收藏到我的收藏夹",
          color: result === "already" ? "warning" : "success",
        });
      }
    } catch (error: any) {
      addToast({ title: error?.message || "操作失败，请稍后重试", color: "danger" });
    } finally {
      setSubmitting(false);
    }
  };

  const handleBBPSubscribe = async (data: BBPPlaylistPreview) => {
    if (!bbpToken) {
      addToast({ title: "请先登录 BBPlayer 账号", color: "warning" });
      return;
    }
    setSubmitting(true);
    try {
      const result = await subscribeBbpPlaylist(data);
      addToast({
        title: result === "already" ? "已订阅该歌单" : "已订阅歌单",
        color: result === "already" ? "warning" : "success",
      });
    } catch (error: any) {
      addToast({ title: error?.message || "订阅失败", color: "danger" });
    } finally {
      setSubmitting(false);
    }
  };

  const handleOpen = () => {
    if (!preview) return;
    if (preview.source === "bilibili") {
      navigate(
        `/collection/${preview.info.id}?type=${CollectionType.Favorite}&mid=${preview.info.upper?.mid ?? preview.info.mid}`,
      );
    } else {
      navigate(`/collection/${preview.data.playlist.id}?source=bbplayer&role=subscriber`);
    }
    onOpenChange(false);
  };

  const biliInfo = preview?.source === "bilibili" ? preview.info : null;
  const bbpData = preview?.source === "bbplayer" ? preview.data : null;
  const isBBPSubscribed = Boolean(bbpData && bbpPlaylists.some(item => item.id === bbpData.playlist.id));
  const fromShare = Boolean(initialLink);
  const modalTitle = fromShare ? (bbpData ? "导入分享的歌单" : "导入分享的收藏夹") : "通过链接添加收藏夹";

  return (
    <Modal radius="md" size="md" isOpen={isOpen} onOpenChange={onOpenChange} disableAnimation>
      <ModalContent>
        <ModalHeader className="py-3">{modalTitle}</ModalHeader>
        <ModalBody className="space-y-4 pb-6">
          <div className="flex items-end gap-2">
            <Input
              label="收藏夹链接"
              labelPlacement="outside"
              placeholder="粘贴 B 站收藏夹链接或 BBPlayer 歌单链接"
              value={value}
              onValueChange={setValue}
              onKeyDown={event => {
                if (event.key === "Enter") void handleResolve();
              }}
              startContent={<RiLink size={16} className="text-foreground-400" />}
              isDisabled={loading || submitting}
            />
            <Button color="primary" onPress={handleResolve} isLoading={loading} isDisabled={submitting}>
              解析
            </Button>
          </div>

          {fromShare && !preview && !loading ? (
            <div className="text-foreground-400 text-xs">链接来自分享，确认下方内容后点击按钮导入。</div>
          ) : null}

          {biliInfo ? (
            <div className="border-content2 rounded-medium space-y-3 border p-3">
              <div className="flex gap-3">
                <Image
                  radius="md"
                  src={biliInfo.cover}
                  alt={biliInfo.title}
                  width={120}
                  height={90}
                  params="672w_378h_1c.avif"
                />
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="truncate font-medium">{biliInfo.title || "未命名收藏夹"}</div>
                  <div className="text-foreground-400 text-xs">
                    {biliInfo.upper?.name || "未知作者"} · {biliInfo.media_count} 条内容
                  </div>
                  {biliInfo.intro ? (
                    <div className="text-foreground-400 line-clamp-2 text-xs">{biliInfo.intro}</div>
                  ) : null}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  color={biliInfo.fav_state === 1 ? "default" : "primary"}
                  variant={biliInfo.fav_state === 1 ? "flat" : "solid"}
                  startContent={biliInfo.fav_state === 1 ? <RiStarFill size={16} /> : <RiStarLine size={16} />}
                  isLoading={submitting}
                  onPress={() => handleBiliToggle(biliInfo)}
                >
                  {biliInfo.fav_state === 1 ? "取消收藏" : "收藏到我的收藏夹"}
                </Button>
                <Button size="sm" variant="flat" startContent={<RiExternalLinkLine size={16} />} onPress={handleOpen}>
                  打开收藏夹
                </Button>
              </div>
            </div>
          ) : null}

          {bbpData ? (
            <div className="border-content2 rounded-medium space-y-3 border p-3">
              <div className="flex gap-3">
                <Image
                  radius="md"
                  src={bbpData.playlist.cover_url ?? undefined}
                  alt={bbpData.playlist.title}
                  width={120}
                  height={90}
                  params="672w_378h_1c.avif"
                />
                <div className="min-w-0 flex-1 space-y-1">
                  <div className="truncate font-medium">{bbpData.playlist.title || "未命名歌单"}</div>
                  <div className="text-foreground-400 text-xs">
                    {bbpData.owner?.name || "未知作者"} · {bbpData.playlist.track_count} 首
                  </div>
                  {bbpData.playlist.description ? (
                    <div className="text-foreground-400 line-clamp-2 text-xs">{bbpData.playlist.description}</div>
                  ) : null}
                </div>
              </div>
              <div className="flex items-center gap-2">
                <Button
                  size="sm"
                  color={isBBPSubscribed ? "default" : "primary"}
                  variant={isBBPSubscribed ? "flat" : "solid"}
                  startContent={<RiStarLine size={16} />}
                  isLoading={submitting}
                  isDisabled={isBBPSubscribed}
                  onPress={() => handleBBPSubscribe(bbpData)}
                >
                  {isBBPSubscribed ? "已订阅" : "订阅歌单"}
                </Button>
                <Button size="sm" variant="flat" startContent={<RiExternalLinkLine size={16} />} onPress={handleOpen}>
                  打开歌单
                </Button>
              </div>
            </div>
          ) : null}
        </ModalBody>
        {preview ? (
          <ModalFooter>
            <Button variant="light" onPress={() => setPreview(null)} isDisabled={submitting}>
              取消
            </Button>
          </ModalFooter>
        ) : null}
      </ModalContent>
    </Modal>
  );
};

export default AddFavLinkModal;
