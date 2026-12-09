import { createEffect, createMemo, For, Show } from "solid-js"
import { useI18n } from "@opencode/ui/context/i18n"
import { BasicTool } from "../components/basic-tool"
import { createImagePreview } from "../components/image-preview"
import { computerStep } from "./computer-step"
import type { ToolProps } from "./tool-renderer"

export { isComputerTool } from "./computer-name"
export { computerStep } from "./computer-step"

/**
 * A computer-use call as one plain line; opening it shows what the tool returned. Images it
 * returned, such as a screenshot the user asked for, stay in view under the line.
 */
export function ComputerTool(props: ToolProps) {
  const i18n = useI18n()
  const line = createMemo(() => computerStep(i18n, props.tool, props.input, props.output))

  return (
    <>
      <BasicTool
        {...props}
        icon="window-cursor"
        hasContent={!!props.output}
        trigger={{ title: line() }}
      >
        <Show when={props.output}>
          <div data-component="tool-output" data-scrollable tabIndex={0} role="region" aria-label={line()}>
            <pre class="whitespace-pre-wrap break-words font-mono text-[12px] leading-4 text-v2-text-text-muted">
              {props.output}
            </pre>
          </div>
        </Show>
      </BasicTool>
      <Show when={props.images}>{(images) => <ToolImages images={images()} alt={line()} />}</Show>
    </>
  )
}

/** Shown at their own size up to the chat's width; clicking one opens it full size. */
function ToolImages(props: { images: string[]; alt: string }) {
  const preview = createImagePreview()
  let root!: HTMLDivElement
  createEffect(() => {
    void props.images.length
    preview(root)
  })

  return (
    <div ref={root} data-component="tool-images" class="flex flex-col gap-2 pt-2">
      <For each={props.images}>
        {(src) => (
          <img
            src={src}
            alt={props.alt}
            class="max-h-[480px] w-auto max-w-full cursor-zoom-in rounded-lg border-[0.5px] border-v2-border-border-muted object-contain"
          />
        )}
      </For>
    </div>
  )
}
