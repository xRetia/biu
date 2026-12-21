import AddFavLinkModal from "@/components/add-fav-link-modal";
import { useDeepLinkStore } from "@/store/deep-link";

const ImportFavLinkModal = () => {
  const importLink = useDeepLinkStore(s => s.importLink);
  const importSeq = useDeepLinkStore(s => s.importSeq);
  const closeImportModal = useDeepLinkStore(s => s.closeImportModal);

  return (
    <AddFavLinkModal
      isOpen={importLink !== null}
      onOpenChange={open => {
        if (!open) closeImportModal();
      }}
      initialLink={importLink ?? ""}
      requestKey={importSeq}
    />
  );
};

export default ImportFavLinkModal;
