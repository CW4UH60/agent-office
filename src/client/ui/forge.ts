// GitLab's words on a floor whose project is on a GitLab: "MR !12" where the office says "PR #12".
import { gitlabWords, onGitLab } from '../../shared/forge-words';
import { store } from '../state';

/** Whether the floor you're on is a GitLab's. */
export const onGitLabFloor = (): boolean => onGitLab(store.project?.remote);

/** `text` in the words of the floor you're on: GitLab's on a GitLab floor (where it's GitLab, never GitHub), else as it is. */
export const forgeText = (text: string): string => (onGitLabFloor() ? gitlabWords(text) : text);
