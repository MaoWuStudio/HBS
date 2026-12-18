// SPDX-License-Identifier: MPL-2.0
import type {
  VerificationRef,
  WorkArtifactRef,
} from '../workspace/workContext'

export interface PlanStepDto {
  id: string;
  index: number;
  title: string;
  description?: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped';
  affectedFiles?: string[];
  targetRefs?: WorkArtifactRef[];
  contextRefs?: WorkArtifactRef[];
  verificationRefs?: VerificationRef[];
  acceptanceCriteria?: string;
  dependencies?: string[];
  notes?: string;
  priority?: number;
  parentStepId?: string | null;
  sourceBlockId?: string;
  annotations?: PlanAnnotation[];
}

export interface PlanAnnotation {
  id: string;
  stepId: string;
  authorId: string;
  authorName: string;
  authorRole?: string;
  content: string;
  targetRefs?: WorkArtifactRef[];
  priority: 'normal' | 'notice' | 'important';
  createdAt: string;
  parentAnnotationId?: string | null;
}

export interface PlanStep {
  id: string;
  index: number;
  title: string;
  status: 'pending' | 'in_progress' | 'completed' | 'failed' | 'skipped';
  description?: string;
  affectedFiles?: string[];
  targetRefs?: WorkArtifactRef[];
  contextRefs?: WorkArtifactRef[];
  verificationRefs?: VerificationRef[];
  acceptanceCriteria?: string;
  dependencies?: string[];
  notes?: string;
  priority?: number;
  annotations?: PlanAnnotation[];
  sourceBlockId?: string;
  parentStepId?: string | null;
}
