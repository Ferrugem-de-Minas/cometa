import { useLocation, useNavigate, useRevalidator } from 'react-router-dom';

import * as models from '../../models';

/** Atualiza a tela depois de uma mudança do MCP. Se ela tirou a coleção aberta, sai dela. */
export function useMcpRefresh() {
  const { pathname } = useLocation();
  const navigate = useNavigate();
  const { revalidate } = useRevalidator();
  return async () => {
    const [, organization, projectId, workspaceId] = pathname.match(/^(\/organization\/[^/]+)\/project\/([^/]+)(?:\/workspace\/([^/]+))?/) || [];
    if (projectId && !(await models.project.getById(projectId))) {
      navigate(organization);
    } else if (workspaceId && !(await models.workspace.getById(workspaceId))) {
      navigate(`${organization}/project/${projectId}`);
    } else {
      revalidate();
    }
  };
}
