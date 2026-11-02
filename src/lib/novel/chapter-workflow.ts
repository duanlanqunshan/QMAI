export type ChapterTaskType = "write_chapter" | "edit_chapter"
export type ChapterWorkflowMode = "standard" | "deep"

export type ResolvedChapterWorkflow =
  | "standard-write"
  | "deep-write"
  | "standard-edit"
  | "deep-edit"

export function resolveChapterWorkflow(input: {
  taskType: ChapterTaskType
  workflow: ChapterWorkflowMode
}): ResolvedChapterWorkflow {
  if (input.taskType === "write_chapter") {
    return input.workflow === "deep" ? "deep-write" : "standard-write"
  }
  return input.workflow === "deep" ? "deep-edit" : "standard-edit"
}
