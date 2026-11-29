import { Eye, FileCode } from 'lucide-react';
import { useEffect, useId, useMemo, useRef, useState } from 'react';
import { useTranslation } from 'react-i18next';
import type { WorktreeDiff } from '../../../../shared/types';
import { cn } from '../../../lib/utils';
import {
  AlertDialog,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from '../../ui/alert-dialog';
import { Badge } from '../../ui/badge';
import { Button } from '../../ui/button';
import { Input } from '../../ui/input';
import { Label } from '../../ui/label';

interface DiffViewDialogProps {
  open: boolean;
  worktreeDiff: WorktreeDiff | null;
  onOpenChange: (open: boolean) => void;
}

/**
 * Dialog displaying the list of changed files with their status and line changes
 */
export function DiffViewDialog({
  open,
  worktreeDiff,
  onOpenChange
}: DiffViewDialogProps) {
  const { t } = useTranslation(['taskReview', 'common']);
  // zeenha fork: in-memory path filter so reviewers can find a file in large diffs (task 215)
  const [query, setQuery] = useState('');
  const inputRef = useRef<HTMLInputElement>(null);
  const inputId = useId();

  const files = worktreeDiff?.files;
  const totalFiles = files?.length ?? 0;
  const normalizedQuery = query.trim().toLowerCase();
  const filteredFiles = useMemo(() => {
    if (!files) return [];
    if (!normalizedQuery) return files;
    return files.filter((f) => f.path.toLowerCase().includes(normalizedQuery));
  }, [files, normalizedQuery]);

  useEffect(() => {
    if (!open) setQuery('');
  }, [open]);

  return (
    <AlertDialog open={open} onOpenChange={onOpenChange}>
      <AlertDialogContent className="max-w-2xl max-h-[80vh] overflow-hidden flex flex-col">
        <AlertDialogHeader>
          <AlertDialogTitle className="flex items-center gap-2">
            <Eye className="h-5 w-5 text-purple-400" />
            {t('taskReview:diffView.title')}
          </AlertDialogTitle>
          <AlertDialogDescription>
            {worktreeDiff?.summary || t('taskReview:diffView.noChanges')}
          </AlertDialogDescription>
        </AlertDialogHeader>
        {totalFiles > 0 && (
          <div className="mt-4 mb-2 shrink-0 space-y-2">
            <Label htmlFor={inputId}>{t('taskReview:diffView.filterLabel')}</Label>
            <Input
              id={inputId}
              ref={inputRef}
              type="search"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={t('taskReview:diffView.filterPlaceholder')}
              spellCheck={false}
              autoComplete="off"
            />
            <div aria-live="polite" className="text-xs text-muted-foreground">
              {normalizedQuery && t('taskReview:diffView.matchCount', {
                count: filteredFiles.length,
                total: totalFiles,
              })}
            </div>
          </div>
        )}
        <div className="flex-1 overflow-auto min-h-0 -mx-6 px-6">
          {totalFiles === 0 ? (
            <div className="text-center py-8 text-muted-foreground">
              {t('taskReview:diffView.noChangedFiles')}
            </div>
          ) : filteredFiles.length === 0 ? (
            <div className="text-center py-8 text-muted-foreground space-y-2">
              <p role="status">{t('taskReview:diffView.noMatches')}</p>
              <Button
                variant="outline"
                size="sm"
                onClick={() => {
                  setQuery('');
                  inputRef.current?.focus();
                }}
              >
                {t('taskReview:diffView.clearFilter')}
              </Button>
            </div>
          ) : (
            <div className="space-y-2">
              {filteredFiles.map((file) => (
                <div
                  key={file.path}
                  className="flex items-start justify-between p-2 rounded-lg bg-secondary/30 hover:bg-secondary/50 transition-colors"
                >
                  <div className="flex items-start gap-2 min-w-0 flex-1">
                    <FileCode className={cn(
                      'h-4 w-4 shrink-0 mt-0.5',
                      file.status === 'added' && 'text-success',
                      file.status === 'deleted' && 'text-destructive',
                      file.status === 'modified' && 'text-info',
                      file.status === 'renamed' && 'text-warning'
                    )} />
                    <span className="text-sm font-mono break-all min-w-0">{file.path}</span>
                  </div>
                  <div className="flex items-center gap-2 shrink-0 ml-2">
                    <Badge
                      variant="secondary"
                      className={cn(
                        'text-xs',
                        file.status === 'added' && 'bg-success/10 text-success',
                        file.status === 'deleted' && 'bg-destructive/10 text-destructive',
                        file.status === 'modified' && 'bg-info/10 text-info',
                        file.status === 'renamed' && 'bg-warning/10 text-warning'
                      )}
                    >
                      {file.status}
                    </Badge>
                    <span className="text-xs text-success">+{file.additions}</span>
                    <span className="text-xs text-destructive">-{file.deletions}</span>
                  </div>
                </div>
              ))}
            </div>
          )}
        </div>
        <AlertDialogFooter className="mt-4">
          <AlertDialogCancel>{t('common:buttons.close')}</AlertDialogCancel>
        </AlertDialogFooter>
      </AlertDialogContent>
    </AlertDialog>
  );
}
