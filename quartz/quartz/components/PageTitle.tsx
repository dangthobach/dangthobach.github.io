import { pathToRoot } from "../util/path"
import { QuartzComponent, QuartzComponentConstructor, QuartzComponentProps } from "./types"
import { classNames } from "../util/lang"
import { i18n } from "../i18n"

const PageTitle: QuartzComponent = ({ fileData, cfg, displayClass }: QuartzComponentProps) => {
  const title = cfg?.pageTitle ?? i18n(cfg.locale).propertyDefaults.title
  const baseDir = pathToRoot(fileData.slug!)
  return (
    <h2 class={classNames(displayClass, "page-title")}>
      <a href={baseDir} aria-label={title}>
        <span class="brand-mark" aria-hidden="true">
          DB
        </span>
        <span class="brand-copy">
          <span class="brand-name">{title}</span>
          <span class="brand-subtitle">Engineering research system</span>
        </span>
      </a>
    </h2>
  )
}

PageTitle.css = `
.page-title {
  margin: 0;
  font-family: var(--titleFont);
}

.page-title > a {
  display: flex;
  align-items: center;
  gap: 0.72rem;
  color: var(--dark);
}

.brand-mark {
  display: grid;
  place-items: center;
  flex: 0 0 auto;
  width: 2.35rem;
  height: 2.35rem;
  border: 2px solid var(--dark);
  border-radius: 0;
  color: var(--dark);
  background: transparent;
  box-shadow: none;
  font-family: var(--codeFont);
  font-size: 0.72rem;
  font-weight: 800;
  letter-spacing: -0.03em;
}

.brand-copy {
  display: flex;
  min-width: 0;
  flex-direction: column;
}

.brand-name {
  overflow: hidden;
  color: var(--dark);
  font-size: 0.94rem;
  font-weight: 800;
  line-height: 1.2;
  text-overflow: ellipsis;
  white-space: nowrap;
}

.brand-subtitle {
  margin-top: 0.16rem;
  color: var(--gray);
  font-family: var(--codeFont);
  font-size: 0.6rem;
  font-weight: 600;
  letter-spacing: 0.1em;
  text-transform: uppercase;
}

@media (max-width: 800px) {
  .brand-copy { display: none; }
  .brand-mark { width: 2rem; height: 2rem; }
}
`

export default (() => PageTitle) satisfies QuartzComponentConstructor
