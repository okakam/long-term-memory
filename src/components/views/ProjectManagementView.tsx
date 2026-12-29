import { ProjectManagementPanel, type AccessibleProject } from '@/components/project-management/ProjectManagementPanel';

interface ProjectManagementViewProps {
  projects: AccessibleProject[];
  currentUserId: string;
  selectedProjectId?: string;
  canManageShared?: boolean;
}

export function ProjectManagementView({ projects, currentUserId, selectedProjectId, canManageShared }: ProjectManagementViewProps) {
  return (
    <main className="dashboard-shell">
      <header className="dashboard-heading">
        <div>
          <p className="eyebrow">PROJECTS</p>
          <h1>プロジェクト管理</h1>
          <p className="muted">プロジェクトの作成、メンバー、自動棚卸しを管理します。</p>
        </div>
      </header>
      <ProjectManagementPanel
        initialProjects={projects}
        currentUserId={currentUserId}
        selectedProjectId={selectedProjectId}
        canManageShared={canManageShared}
      />
    </main>
  );
}
