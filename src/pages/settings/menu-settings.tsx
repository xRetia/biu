import React from "react";
import { type Control, Controller } from "react-hook-form";

import { DefaultMenuList } from "@/common/constants/menus";
import SelectAllCheckboxGroup from "@/components/select-all-checkbox-group";
import { getItemKey, useFavoritesStore } from "@/store/favorite";
import { useUser } from "@/store/user";

import { SectionTitle } from "./setting-row";

interface MenuSettingsProps {
  control: Control<AppSettings>;
}

const MenuSettings: React.FC<MenuSettingsProps> = ({ control }) => {
  const user = useUser(state => state.user);
  const createdFavorites = useFavoritesStore(state => state.createdFavorites);
  const collectedFavorites = useFavoritesStore(state => state.collectedFavorites);

  return (
    <div className="space-y-6">
      <SectionTitle>设置侧边菜单项显示和隐藏</SectionTitle>
      <div className="space-y-4">
        <div className="text-medium mb-3 font-medium">系统默认菜单</div>
        <Controller
          control={control}
          name="hiddenMenuKeys"
          render={({ field }) => {
            const groupKeys = DefaultMenuList.filter(i => i.href).map(i => i.href!);
            const selectedKeys = groupKeys.filter(k => !field.value.includes(k));

            const handleSelectionChange = (newSelectedKeys: string[]) => {
              const outsideHidden = field.value.filter(k => !groupKeys.includes(k));
              const hiddenInGroup = groupKeys.filter(k => !newSelectedKeys.includes(k));
              const nextHidden = Array.from(new Set([...outsideHidden, ...hiddenInGroup]));
              field.onChange(nextHidden);
            };

            const items = DefaultMenuList.filter(i => (user?.isLogin ? true : !i.needLogin)).map(item => ({
              value: item.href!,
              label: item.title,
            }));

            return (
              <SelectAllCheckboxGroup
                groupName="系统默认菜单"
                groupKeys={groupKeys}
                selectedKeys={selectedKeys}
                onSelectionChange={handleSelectionChange}
                items={items}
              />
            );
          }}
        />

        {user?.isLogin && (
          <>
            <div className="text-medium mb-3 font-medium">个人创建菜单</div>
            <Controller
              control={control}
              name="hiddenMenuKeys"
              render={({ field }) => {
                const groupKeys = (createdFavorites ?? []).map(i => getItemKey(i));
                const selectedKeys = groupKeys.filter(k => !field.value.includes(k));

                const handleSelectionChange = (newSelectedKeys: string[]) => {
                  const outsideHidden = field.value.filter(k => !groupKeys.includes(k));
                  const hiddenInGroup = groupKeys.filter(k => !newSelectedKeys.includes(k));
                  const nextHidden = Array.from(new Set([...outsideHidden, ...hiddenInGroup]));
                  field.onChange(nextHidden);
                };

                const ownFolderMap = new Map((createdFavorites ?? []).map(i => [getItemKey(i), i.title]));
                const items = groupKeys.map(key => ({
                  value: key,
                  label: ownFolderMap.get(key) || key,
                }));

                return (
                  <SelectAllCheckboxGroup
                    groupName="个人创建菜单"
                    groupKeys={groupKeys}
                    selectedKeys={selectedKeys}
                    onSelectionChange={handleSelectionChange}
                    disabled={!groupKeys.length}
                    items={items}
                  />
                );
              }}
            />

            <div className="text-medium mb-3 font-medium">个人收藏菜单</div>
            <Controller
              control={control}
              name="hiddenMenuKeys"
              render={({ field }) => {
                const groupKeys = (collectedFavorites ?? []).map(i => getItemKey(i));
                const selectedKeys = groupKeys.filter(k => !field.value.includes(k));

                const handleSelectionChange = (newSelectedKeys: string[]) => {
                  const outsideHidden = field.value.filter(k => !groupKeys.includes(k));
                  const hiddenInGroup = groupKeys.filter(k => !newSelectedKeys.includes(k));
                  const nextHidden = Array.from(new Set([...outsideHidden, ...hiddenInGroup]));
                  field.onChange(nextHidden);
                };

                const collectedFolderMap = new Map((collectedFavorites ?? []).map(i => [getItemKey(i), i.title]));
                const items = groupKeys.map(key => ({
                  value: key,
                  label: collectedFolderMap.get(key) || key,
                }));

                return (
                  <SelectAllCheckboxGroup
                    groupName="个人收藏菜单"
                    groupKeys={groupKeys}
                    selectedKeys={selectedKeys}
                    onSelectionChange={handleSelectionChange}
                    disabled={!groupKeys.length}
                    items={items}
                  />
                );
              }}
            />
          </>
        )}
      </div>
    </div>
  );
};

export default MenuSettings;
