/** One radio row of a settings choice: label, hint, checked. */
export const ModeOption = ({
  name,
  label,
  hint,
  checked,
  onPick,
}: {
  /** The radio group every option of one choice shares. */
  name: string;
  label: string;
  hint: string;
  checked: boolean;
  onPick: () => void;
}) => (
  <label className="flex cursor-pointer items-center gap-2 text-sm">
    <input
      type="radio"
      name={name}
      className="size-4 accent-foreground"
      checked={checked}
      onChange={onPick}
    />
    <span className="shrink-0 whitespace-nowrap">{label}</span>
    <span className="text-muted-foreground text-xs">{hint}</span>
  </label>
);
