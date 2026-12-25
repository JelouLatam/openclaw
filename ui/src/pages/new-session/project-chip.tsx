import { lazy } from "solid-js";
import { Icon } from "../../components/solid/icon.tsx";
import { pathDisplayName } from "../../lib/path-display.ts";
import { t } from "../../lib/reactive/i18n.ts";
import type { ProjectBrowserFocus } from "./draft-place-browser.ts";
import { SessionPicker } from "./picker.tsx";
import { createProjectCatalog } from "./project-catalog-section.tsx";
import { repositoryOfUrl } from "./project-catalog.ts";
import type { resolveProjectChip } from "./project-chip.ts";
import type { NewSessionPlaceControlsOptions } from "./target-controls.ts";

const ProjectPickerContent = lazy(() => import("./project-picker-content.tsx"), {
  export: "ProjectPickerContent",
});

export type ProjectChipProps = {
  params: NewSessionPlaceControlsOptions;
  state: ReturnType<typeof resolveProjectChip>;
  nativeTerminal: boolean;
  focus?: ProjectBrowserFocus;
};

export function ProjectChip(props: ProjectChipProps) {
  const catalog = createProjectCatalog(() => props.params);
  const catalogLabel = () => {
    const { projectId, projects, remoteProject } = props.params.place.browser;
    const repository = projectId
      ? projects.find((project) => project.id === projectId)?.repositoryIdentity?.toLowerCase()
      : remoteProject && repositoryOfUrl(remoteProject.cloneUrl);
    return repository ? catalog()?.byRepository.get(repository)?.label : undefined;
  };
  // A chosen device folder shows its own name; an empty path shows the choice.
  const label = () => {
    const deviceFolder = props.params.place.deviceFolder;
    if (!deviceFolder) {
      return catalogLabel() ?? props.state.label;
    }
    return pathDisplayName(deviceFolder.path.trim()) || t("newSession.deviceFolder");
  };
  return (
    <SessionPicker
      lazy
      kind="project"
      label={`${t("newSession.what")}: ${label()}`}
      value={label()}
      icon={
        <Icon
          name={
            props.params.place.browser.projectId || props.params.place.browser.remoteProject
              ? "book"
              : "folder"
          }
        />
      }
      triggerAttributes={{ "data-project-id": props.params.place.browser.projectId || undefined }}
      params={props.params}
    >
      <ProjectPickerContent
        params={props.params}
        catalog={catalog()}
        state={props.state}
        nativeTerminal={props.nativeTerminal}
        focus={props.focus}
      />
    </SessionPicker>
  );
}
