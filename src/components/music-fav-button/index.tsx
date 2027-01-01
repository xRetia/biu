import { useEffect, useMemo } from "react";
import { useLocation, useNavigate } from "react-router";

import { addToast } from "@heroui/react";
import { RiStarFill, RiStarLine } from "@remixicon/react";

import { resolveFavoriteTarget } from "@/common/utils/fav-target";
import IconButton from "@/components/icon-button";
import { useModalStore } from "@/store/modal";
import { useMusicFavStore } from "@/store/music-fav";
import { usePlayList } from "@/store/play-list";

const MusicFavButton = () => {
  const location = useLocation();
  const navigate = useNavigate();
  const list = usePlayList(s => s.list);
  const playId = usePlayList(s => s.playId);
  const playItem = useMemo(() => list.find(item => item.id === playId), [list, playId]);
  const onOpenFavSelectModal = useModalStore(s => s.onOpenFavSelectModal);
  const isFav = useMusicFavStore(s => s.isFav);
  const refreshIsFav = useMusicFavStore(s => s.refreshIsFav);

  useEffect(() => {
    refreshIsFav();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [playItem]);

  const handleOpen = async () => {
    if (!playItem) return;
    let target;
    try {
      target = await resolveFavoriteTarget(playItem);
    } catch (error) {
      addToast({
        title: "无法收藏",
        description: error instanceof Error ? error.message : String(error),
        color: "danger",
      });
      return;
    }
    onOpenFavSelectModal({
      ...target,
      title: "收藏",
      playData: playItem,
      onSuccess: () => {
        // 收藏弹窗可能同时修改 B站收藏夹与 BBPlayer 歌单，统一重新查询共享收藏状态
        void refreshIsFav();

        if (location.pathname.startsWith("/collection/")) {
          const searchParams = new URLSearchParams(location.search);
          searchParams.set("refresh", Date.now().toString());

          navigate(
            {
              pathname: location.pathname,
              search: `?${searchParams.toString()}`,
            },
            {
              replace: true,
            },
          );
        }
      },
    });
  };

  return (
    <IconButton onPress={handleOpen} aria-label={isFav ? "取消收藏" : "收藏"}>
      {isFav ? <RiStarFill size={18} className="text-primary" /> : <RiStarLine size={18} />}
    </IconButton>
  );
};

export default MusicFavButton;
