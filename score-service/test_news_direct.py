from news_service import get_news_status
import json

result = get_news_status(19.0596, 72.8295)  # Bandra
print(json.dumps(result, indent=2, default=str))
