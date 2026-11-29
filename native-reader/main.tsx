import { createRoot } from 'react-dom/client';
import OfflineReader from '../src/native-reader/OfflineReader';
import '../src/index.css';
import '../src/native-reader/reader.css';

const root = document.getElementById('root');
if (root) createRoot(root).render(<OfflineReader />);