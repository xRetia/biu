const LyricResultTitle = ({ name, wordTimed }: { name: string; wordTimed?: boolean }) => (
  <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
    <span className="min-w-0 break-words">{name}</span>
    {wordTimed && (
      <span className="bg-primary text-primary-foreground rounded-full px-2 py-0.5 text-xs font-medium whitespace-nowrap">
        逐字
      </span>
    )}
  </div>
);

export default LyricResultTitle;
