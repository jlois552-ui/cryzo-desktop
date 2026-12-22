import { type ComponentProps } from "solid-js"

export const Mark = (props: { class?: string }) => {
  return (
    <svg
      data-component="logo-mark"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="0 0 512 512"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect width="512" height="512" rx="112" fill="#111713" />
      <path d="M330 153a129 129 0 1 0 0 206" stroke="#D6E8D9" stroke-width="53" stroke-linecap="round" />
      <path d="m279 209 55 47-55 47" stroke="#91B79A" stroke-width="31" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  )
}

export const Splash = (props: Pick<ComponentProps<"svg">, "ref" | "class">) => {
  return (
    <svg
      ref={props.ref}
      data-component="logo-splash"
      classList={{ [props.class ?? ""]: !!props.class }}
      viewBox="0 0 512 512"
      fill="none"
      xmlns="http://www.w3.org/2000/svg"
    >
      <rect width="512" height="512" rx="112" fill="#111713" />
      <path d="M330 153a129 129 0 1 0 0 206" stroke="#D6E8D9" stroke-width="53" stroke-linecap="round" />
      <path d="m279 209 55 47-55 47" stroke="#91B79A" stroke-width="31" stroke-linecap="round" stroke-linejoin="round" />
    </svg>
  )
}

export const Logo = (props: { class?: string }) => {
  return (
    <svg
      xmlns="http://www.w3.org/2000/svg"
      viewBox="0 0 176 44"
      fill="none"
      classList={{ [props.class ?? ""]: !!props.class }}
    >
      <g transform="translate(2 2) scale(0.078125)">
        <rect width="512" height="512" rx="112" fill="#111713" />
        <path d="M330 153a129 129 0 1 0 0 206" stroke="#D6E8D9" stroke-width="53" stroke-linecap="round" />
        <path d="m279 209 55 47-55 47" stroke="#91B79A" stroke-width="31" stroke-linecap="round" stroke-linejoin="round" />
      </g>
      <text
        x="56"
        y="31"
        fill="var(--icon-strong-base)"
        font-family="'JetBrains Mono', ui-monospace, 'SF Mono', Menlo, Consolas, monospace"
        font-size="29"
        font-weight="600"
        letter-spacing="-1.2"
      >
        cryzo
      </text>
    </svg>
  )
}
