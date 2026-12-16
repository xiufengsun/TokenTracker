import React from "react";
import { useGlass } from "../foundation/AppearanceProvider.jsx";
import { cn } from "../../lib/cn";
import { Control, GLASS_GROUP_TINT } from "./GlassControls.jsx";

/**
 * Button - OpenAI 风格的按钮组件
 *
 * @param {Object} props
 * @param {React.ReactNode} props.children - 按钮内容
 * @param {'primary'|'secondary'|'ghost'} [props.variant='primary'] - 按钮变体
 * @param {'sm'|'md'|'lg'} [props.size='md'] - 按钮尺寸
 * @param {function} [props.onClick] - 点击事件处理函数
 * @param {boolean} [props.disabled=false] - 是否禁用
 * @param {boolean} [props.glass=true] - 玻璃模式下是否绘制材质，关闭时保留胶囊轮廓
 * @param {string} [props.className] - 额外的 CSS 类名
 * @param {React.ElementType} [props.as] - 渲染的元素类型
 */
export function Button({
  children,
  variant = "primary",
  size = "md",
  onClick,
  disabled = false,
  glass = true,
  className = "",
  as: Component = "button",
  ...props
}) {
  const kit = useGlass();
  const baseStyles = `inline-flex items-center justify-center font-medium transition-all duration-200 ${kit ? "rounded-full" : "rounded-md"} focus:outline-none focus:ring-2 focus:ring-oai-blue/30 active:scale-[0.98] active:duration-100`;

  const variantStyles = {
    primary:
      "bg-oai-black dark:bg-oai-white text-white dark:text-oai-black border border-transparent hover:bg-oai-gray-800 dark:hover:bg-oai-gray-200 active:bg-oai-gray-900 dark:active:bg-oai-gray-300 disabled:bg-oai-gray-300 dark:disabled:bg-oai-gray-700 disabled:text-oai-gray-500 dark:disabled:text-oai-gray-400 focus:ring-oai-brand/30 transition-colors duration-200",
    secondary:
      "bg-oai-white dark:bg-oai-gray-900 text-oai-black dark:text-oai-white border border-oai-gray-300 dark:border-oai-gray-700 hover:border-oai-brand hover:text-oai-brand active:bg-oai-gray-50 dark:active:bg-oai-gray-800 active:border-oai-brand-dark disabled:text-oai-gray-400 dark:disabled:text-oai-gray-500 disabled:border-oai-gray-200 dark:disabled:border-oai-gray-700 focus:ring-oai-brand/30 transition-colors duration-200",
    ghost:
      "bg-transparent text-oai-gray-600 dark:text-oai-gray-300 border border-transparent hover:text-oai-brand hover:bg-oai-brand-50/50 dark:hover:bg-oai-brand-950/30 active:bg-oai-brand-50 dark:active:bg-oai-brand-900/50 disabled:text-oai-gray-400 dark:disabled:text-oai-gray-500 focus:ring-oai-brand/30 transition-colors duration-200",
  };

  const sizeStyles = {
    sm: "h-8 px-3 text-sm",
    md: "h-10 px-4 text-sm",
    lg: "h-12 px-6 text-base",
  };

  const disabledStyles = disabled
    ? "cursor-not-allowed opacity-60"
    : "cursor-pointer";

  const mergedClassName = `${baseStyles} ${variantStyles[variant]} ${sizeStyles[size]} ${disabledStyles} ${className}`;
  if (kit && glass) {
    // The kit's tinted preset draws the primary action's own solid fill.
    const primary = variant === "primary";
    // Compact icon controls and row actions have custom hit areas. Use
    // GlassLayer on their existing host instead of resizing GlassButton.
    if (variant === "ghost" || /(?:^|\s)!?(?:h-|w-\d|p-0)/.test(className)) {
      return (
        <Control as={Component} material={primary ? "tinted" : undefined} className={mergedClassName} onClick={onClick}
          disabled={disabled} {...props}>{children}</Control>
      );
    }
    const glassProps = {
      size: "sm",
      material: "tinted",
      className: cn(
        primary
          ? "bg-oai-black text-white dark:bg-oai-white dark:text-oai-black"
          : GLASS_GROUP_TINT,
        className,
      ),
    };
    if (Component !== "button") {
      return (
        <kit.GlassButton {...glassProps} asChild>
          <Component onClick={onClick} {...props}>{children}</Component>
        </kit.GlassButton>
      );
    }
    return (
      <kit.GlassButton {...glassProps} onClick={onClick} disabled={disabled} {...props}>
        {children}
      </kit.GlassButton>
    );
  }

  return (
    <Component
      className={mergedClassName}
      onClick={onClick}
      disabled={disabled}
      {...props}
    >
      {children}
    </Component>
  );
}
