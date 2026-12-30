import type { ButtonHTMLAttributes, InputHTMLAttributes, ReactElement, ReactNode } from "react";

export function Control(props: ButtonHTMLAttributes<HTMLButtonElement> & {
  material?: "clear" | "tinted";
  quiet?: boolean;
  tile?: boolean;
}): ReactElement;

export function GlassTextField(props: InputHTMLAttributes<HTMLInputElement> & {
  onValueChange: (value: string) => void;
  clearable?: boolean;
  clearLabel?: string;
  start?: ReactNode;
}): ReactElement;

export const GLASS_GROUP_TINT: string;
