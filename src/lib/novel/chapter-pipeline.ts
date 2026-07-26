import type { IngestResult } from "./chapter-ingest";

export interface ChapterPipelineDeps {
  ingestChapter: (projectPath: string, chapterPath: string) => Promise<IngestResult>;
}

export type ChapterPipeline = (projectPath: string, chapterPath: string) => Promise<IngestResult>;

export const createChapterPipeline = (deps: ChapterPipelineDeps): ChapterPipeline => {
  return async (projectPath, chapterPath) => {
    return deps.ingestChapter(projectPath, chapterPath);
  };
};
