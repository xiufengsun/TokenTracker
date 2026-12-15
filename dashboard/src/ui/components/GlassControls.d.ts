import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactElement, ReactNode } from "react";

export function Control(props: ButtonHTMLAttributes<HTMLButtonElement> & {
  material?: "clear" | "tinted";
  onIntent?: boolean;
  tile?: boolean;
}): ReactElement;

export function GlassTextField(props: InputHTMLAttributes<HTMLInputElement> & {
  onValueChange: (value: string) => void;
  clearable?: boolean;
  clearLabel?: string;
  start?: ReactNode;
}): ReactElement;

export const GLASS_GROUP_TINT: string;

export function DownloadAction(props: {
  children: ReactNode;
  onDownload: () => Promise<boolean>;
  disabled: boolean;
  resetKey: string;
}): ReactElement;
