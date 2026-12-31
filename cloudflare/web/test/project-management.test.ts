import { createElement } from 'react';
import { expect, test } from 'vitest';

import { ProjectManagementPanel, projectManagementHref } from '../src/components/project-management/ProjectManagementPanel';
import { staticMarkup } from './static-markup';

test('ownerにはproject作成とemailによるmember追加を表示する', () => {
  const html = staticMarkup(createElement(ProjectManagementPanel, {
    initialProjects: [{ project_id: 'alpha', role: 'owner' }],
    currentUserId: 'owner',
    selectedProjectId: 'alpha',
  }));

  expect(html).toContain('新しいプロジェクト');
  expect(html).toContain('メールアドレスで追加');
  expect(html).toContain('alpha');
  expect(html).toContain('プロジェクトを削除');
});

test('memberにはmember追加と削除の操作を表示しない', () => {
  const html = staticMarkup(createElement(ProjectManagementPanel, {
    initialProjects: [{ project_id: 'alpha', role: 'member' }],
    currentUserId: 'member',
    selectedProjectId: 'alpha',
  }));

  expect(html).not.toContain('メールアドレスで追加');
  expect(html).not.toContain('プロジェクトを削除');
});

test('project作成と対象選択を左列にまとめ、member管理を右列の独立した領域に置く', () => {
  const html = staticMarkup(createElement(ProjectManagementPanel, {
    initialProjects: [{ project_id: 'alpha', role: 'owner' }],
    currentUserId: 'owner',
    selectedProjectId: 'alpha',
  }));

  expect(html).toMatch(/<div class="project-management-sidebar"><form class="project-create-form"[\s\S]*id="managed-project"[\s\S]*?<\/select><\/div><section class="member-management"/);
});

test('対象projectの選択先はDashboardではなくプロジェクト管理画面にする', () => {
  expect(projectManagementHref('a b')).toBe('/projects?project=a%20b');
});
