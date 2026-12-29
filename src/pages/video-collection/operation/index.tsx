import type { ReactNode } from "react";

import { RiPlayFill, RiPlayListAddLine, RiRefreshLine, RiShareLine } from "@remixicon/react";

import { CollectionType } from "@/common/constants/collection";
import AsyncButton from "@/components/async-button";
import IconButton from "@/components/icon-button";
import SearchWithSort, { type SearchProps } from "@/components/search-with-sort";

import FavToggle, { type FavToggleProps } from "./fav-toggle";
import Menu, { type MenuProps } from "./menu";

interface Props extends FavToggleProps, SearchProps, MenuProps {
  loading?: boolean;
  onPlayAll: () => void;
  onAddToPlayList: () => void;
  onShare?: () => void;
  onRefresh?: () => void;
  refreshing?: boolean;
  /** 外部歌单导入进行中显示的状态按钮（渲染在左按钮组末尾） */
  importStatus?: ReactNode;
}

const Operations = ({
  loading,
  type,
  mediaCount,
  seriesMid,
  attr,
  isFavorite,
  isCreatedBySelf,
  onKeywordSearch,
  orderOptions,
  order,
  onOrderChange,
  onToggleFavorite,
  onPlayAll,
  onAddToPlayList,
  onShare,
  onRefresh,
  refreshing,
  onClearInvalid,
  importStatus,
}: Props) => {
  return (
    <div className="mb-4 flex items-center justify-between">
      <div className="flex items-center space-x-2">
        <AsyncButton color="primary" startContent={<RiPlayFill size={22} />} onPress={onPlayAll} className="text-white">
          播放全部
        </AsyncButton>
        <IconButton size="md" variant="flat" tooltip="添加到播放列表" onPress={onAddToPlayList}>
          <RiPlayListAddLine size={18} />
        </IconButton>
        {onShare ? (
          <IconButton size="md" variant="flat" tooltip="分享收藏夹" onPress={onShare}>
            <RiShareLine size={18} />
          </IconButton>
        ) : null}
        {!loading && type !== CollectionType.VideoSeries && isCreatedBySelf !== true && (
          <FavToggle isFavorite={isFavorite} onToggleFavorite={onToggleFavorite} />
        )}
        {onRefresh && (
          <IconButton size="md" variant="flat" tooltip="刷新" onPress={onRefresh} isDisabled={refreshing}>
            <RiRefreshLine size={18} className={refreshing ? "animate-spin" : undefined} />
          </IconButton>
        )}
        <Menu
          type={type}
          isCreatedBySelf={isCreatedBySelf}
          mediaCount={mediaCount}
          seriesMid={seriesMid}
          attr={attr}
          onClearInvalid={onClearInvalid}
        />
        {importStatus}
      </div>
      <SearchWithSort
        onKeywordSearch={onKeywordSearch}
        immediateSearch={type === CollectionType.VideoSeries}
        orderOptions={orderOptions}
        order={order}
        onOrderChange={onOrderChange}
      />
    </div>
  );
};

export default Operations;
