# Time windows and usage analysis

In the local **Tokens** dashboard, choose **Custom** and set start and end times. The default 00:00 through 24:00 covers each selected day in full. For narrower selections, a half-hour usage record counts when its start in the dashboard's time zone is at or after the selected start and strictly before the end. A selection spanning multiple dates is one continuous range. Both occurrences of a repeated hour during a daylight-saving change count.

The summary, daily details, model breakdown, trend, projects and device totals follow the selection. Rolling totals and the activity heatmap keep their own date ranges. Account reports still use whole days.

Open **Analysis** next to **Daily Breakdown** to switch between tools and models, sort the table, hide the cache column or view and copy the CSV. Downloads contain unrounded token counts and USD amounts. A partial cost is a lower bound. Cache hit rate divides cache reads by non-cached input plus cache reads and cache writes.

Estimated speed uses completed requests with usable local timing. It divides the sum of their output tokens by the sum of their elapsed seconds. The half hour containing completion owns the sample. The same eligibility rules as Sessions apply, so the sample may cover fewer requests than the output column. There is no speed estimate for a model without timing, for an account-wide report, or when the selected device or profile cannot be matched to local sessions.
