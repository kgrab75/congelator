import type { Meta, StoryObj } from '@storybook/react-vite';
import { useState } from 'react';
import { LocationList } from './equipment';

const freezer = {
  id: 'freezer', name: 'Congélateur de la cuisine', template: 'upright', rootLocationId: 'root',
  locations: [
    { id: 'root', name: 'Congélateur de la cuisine', parentId: null, position: 0 },
    { id: 'drawer', name: 'Tiroir supérieur', parentId: 'root', position: 0 },
    { id: 'box', name: 'Bac étroit', parentId: 'drawer', position: 0 },
  ],
} as const;

function LocationExample() {
  const [selected, select] = useState('root');
  return <LocationList freezer={{ ...freezer, locations: [...freezer.locations] }} selected={selected} onSelect={select} />;
}

export default { title: 'Equipment/Locations', component: LocationExample } satisfies Meta<typeof LocationExample>;
export const NestedLocations: StoryObj<typeof LocationExample> = {};
