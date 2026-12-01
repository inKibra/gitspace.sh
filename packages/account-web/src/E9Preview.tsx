import './styles.css';
import { createRoot } from 'react-dom/client';
import { ProjectEnvironment } from './environment/ProjectEnvironment.js';

createRoot(document.getElementById('root')!).render(<ProjectEnvironment projectId="crumb" projectName="Crumb" access="save" setup={<p>Base space setup</p>} />);
