import { useEffect, useState } from 'react';
import { createClient, type Improvement } from '@aap/sdk';
import { ImprovementsView } from './improvements-view.tsx';

const client = createClient();

export function Improvements() {
  const [orders, setOrders] = useState<Improvement[] | null>(null);
  const [error, setError] = useState('');
  useEffect(() => {
    const controller = new AbortController();
    const load = async () => {
      try {
        setOrders(await client.listImprovements(controller.signal));
        setError('');
      } catch {
        if (!controller.signal.aborted) setError('候选队列暂时无法读取。');
      }
    };
    void load();
    const timer = setInterval(() => void load(), 5000);
    return () => { controller.abort(); clearInterval(timer); };
  }, []);

  return <ImprovementsView orders={orders} error={error} />;
}
