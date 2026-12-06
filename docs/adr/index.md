<script setup lang="ts">
import { withBase } from 'vitepress';
import { data as records } from '../.vitepress/decision-records.data.ts';
</script>

# Decision records

Every significant architecture decision is recorded here, one per numbered file, with its context, the decision, its consequences and the alternatives considered ([ADR 0001](0001-record-architecture-decisions)). A record is written in the pull request that makes the decision, and a replaced record is marked as superseded rather than deleted.

<table>
  <thead>
    <tr>
      <th>Number</th>
      <th>Decision</th>
      <th>Status</th>
      <th>Date</th>
    </tr>
  </thead>
  <tbody>
    <tr v-for="record in records" :key="record.url">
      <td>{{ String(record.number).padStart(4, '0') }}</td>
      <td><a :href="withBase(record.url)">{{ record.title }}</a></td>
      <td>{{ record.status }}</td>
      <td>{{ record.date }}</td>
    </tr>
  </tbody>
</table>
