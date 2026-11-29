import { compareDebVersions } from "./debparse.js";

/** Keep open issues even after a retry; only show relevant closed PR history. */
export function pendingSubmissions(submissions, index) {
  return submissions.filter((sub) => {
    if (sub.state === "failed") return true;
    if (!["open", "merged", "closed"].includes(sub.state)) return false;
    const entries = index.get(sub.package) || [];
    if (entries.some((entry) => compareDebVersions(entry.Version, sub.version) === 0)) return false;
    if (sub.state !== "open" && entries.some((entry) => compareDebVersions(entry.Version, sub.version) > 0)) return false;
    if (sub.state === "closed" && submissions.some(other =>
      other !== sub && other.package === sub.package && other.submitter === sub.submitter &&
      other.state !== "failed" && other.created_at > sub.created_at)) return false;
    return true;
  });
}
