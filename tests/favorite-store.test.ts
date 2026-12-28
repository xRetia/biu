import { beforeEach, describe, expect, test } from "vitest";

import { useFavoritesStore, type FavoriteItem } from "@/store/favorite";

const biliItem = (id: number): FavoriteItem => ({ id, title: `Bili ${id}`, source: "bilibili" });
const bbpItem = (bbpId: string): FavoriteItem => ({
  id: 0,
  bbpId,
  title: `BBP ${bbpId}`,
  source: "bbplayer",
  role: "owner",
});

beforeEach(() => {
  useFavoritesStore.setState({
    createdFavorites: [],
    collectedFavorites: [],
    createdOrder: [],
    collectedOrder: [],
  });
});

describe("收藏夹侧边栏同步", () => {
  test("添加 BBPlayer 歌单不会清空已有 B 站收藏夹", () => {
    useFavoritesStore.setState({ createdFavorites: [biliItem(1)], createdOrder: ["bili:1"] });

    useFavoritesStore.getState().addCreatedFavorite(bbpItem("pl-1"));

    const state = useFavoritesStore.getState();
    expect(state.createdFavorites.map(item => item.source)).toEqual(["bbplayer", "bilibili"]);
    expect(state.createdOrder).toEqual(["bbp:pl-1", "bili:1"]);
  });

  test("removeBBPFavorites 只移除 BBPlayer 歌单并保留 B 站收藏", () => {
    useFavoritesStore.setState({
      createdFavorites: [bbpItem("pl-1"), biliItem(1)],
      collectedFavorites: [bbpItem("pl-2"), biliItem(2)],
      createdOrder: ["bbp:pl-1", "bili:1"],
      collectedOrder: ["bbp:pl-2", "bili:2"],
    });

    useFavoritesStore.getState().removeBBPFavorites();

    const state = useFavoritesStore.getState();
    expect(state.createdFavorites.map(item => item.id)).toEqual([1]);
    expect(state.collectedFavorites.map(item => item.id)).toEqual([2]);
    expect(state.createdOrder).toEqual(["bili:1"]);
    expect(state.collectedOrder).toEqual(["bili:2"]);
  });
});
