import { useTranslation } from 'react-i18next';
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from '../ui/dialog';
import type { ReadinessFixAction } from '../../../shared/types';
import { ProjectReadinessPanel } from './ProjectReadinessPanel';

/**
 * zeenha fork: dialog around the read-only readiness panel. The panel only mounts
 * while the dialog is open, so reopening it runs the check again.
 */

interface ProjectReadinessDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  projectId: string | null;
  onOpenSettings: (action: ReadinessFixAction) => void;
}

export function ProjectReadinessDialog({ open, onOpenChange, projectId, onOpenSettings }: ProjectReadinessDialogProps) {
  const { t } = useTranslation('tasks');
  return (
    <Dialog open={open} onOpenChange={onOpenChange}>
      <DialogContent className="max-w-2xl overflow-y-auto">
        <DialogHeader>
          <DialogTitle>{t('readiness.title')}</DialogTitle>
          <DialogDescription>{t('readiness.description')}</DialogDescription>
        </DialogHeader>
        {open && projectId && <ProjectReadinessPanel projectId={projectId} onOpenSettings={onOpenSettings} />}
      </DialogContent>
    </Dialog>
  );
}
